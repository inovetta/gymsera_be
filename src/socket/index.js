/**
 * src/socket/index.js
 *
 * Real-time WebSocket gateway powered by Socket.IO.
 * Provides live bi-directional messaging, typing indicators, read receipts,
 * unread badges, and tenant/user room isolation.
 */
let Server = null;
try {
  Server = require('socket.io').Server;
} catch (loadErr) {
  try {
    Server = require('./socket-bundle').Server;
    console.log('[Socket] Loaded Socket.IO from bundled distribution');
  } catch (bundleErr) {
    console.warn('[Socket] socket.io package not installed and bundle not found:', bundleErr.message);
  }
}

const jwt = require('jsonwebtoken');
const { branchRoom, orgRoom, syncTenantRooms } = require('./branch-rooms');

let _io = null;

/**
 * Room authorization (RT-04, spec §9.2). The server decides every room a
 * socket is in; a client can only ask to join a conversation, and only one it
 * belongs to:
 *  - as the traveler/member (`conversation.userId`), or
 *  - as the host side, when the token's tenant owns the conversation and the
 *    user still belongs to that tenant.
 * Returns `{ conversation, side: 'HOST' | 'USER' }`, or null (treated as
 * "not found": nothing is joined, sent or marked).
 */
const authorizeConversation = async (user, conversationId) => {
  if (!conversationId || typeof conversationId !== 'string') return null;
  const { Conversation } = require('../models/platform');
  const conversation = await Conversation.findByPk(conversationId, { attributes: ['id', 'organizationId', 'userId'] });
  if (!conversation) return null;

  const role = (user.role || '').toUpperCase();
  if (role === 'GYM_HOST' && user.organizationId && conversation.organizationId === user.organizationId) {
    const { userBelongsToTenant } = require('../middleware/tenantContext');
    if (await userBelongsToTenant(user.id, conversation.organizationId)) return { conversation, side: 'HOST' };
  }
  if (conversation.userId === user.id) return { conversation, side: 'USER' };
  return null;
};

const conversationRoom = (conversationId) => `conversation:${conversationId}`;

/** NEW-320: the room every connected platform administrator is in. */
const PLATFORM_ADMIN_ROOM = 'platform_admins';

const joinPlatformAdminRoom = async (socket, userId) => {
  const { User } = require('../models/platform');
  const row = await User.findByPk(userId, { attributes: ['id', 'role'] });
  if (row && row.role === 'PLATFORM_ADMIN') socket.join(PLATFORM_ADMIN_ROOM);
};

/**
 * Initialize Socket.IO with HTTP server instance.
 */
const init = (httpServer) => {
  if (!Server) return null;
  if (_io) return _io;

  try {
    const allowedOrigins = (process.env.CORS_ORIGIN || '*')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);

    _io = new Server(httpServer, {
      cors: {
        origin: (origin, callback) => {
          // Allow all origins, including mobile apps (where origin is null/undefined)
          callback(null, true);
        },
        methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
        credentials: true,
      },
      pingTimeout: 30000,
      pingInterval: 25000,
      transports: ['websocket', 'polling'],
      allowUpgrades: true,
    });

  // 1. JWT Authentication Middleware
  _io.use((socket, next) => {
    try {
      const authHeader = socket.handshake.headers?.authorization;
      // Never from the query string: URLs end up in access logs (RT-04, SEC-07).
      const token =
        socket.handshake.auth?.token ||
        (authHeader && authHeader.replace(/^Bearer\s+/i, ''));

      if (!token) {
        return next(new Error('Authentication error: Token required'));
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const userId = decoded.id || decoded.sub || decoded.userId;
      if (!userId) {
        return next(new Error('Authentication error: Malformed token'));
      }

      socket.user = {
        ...decoded,
        id: userId,
      };

      next();
    } catch (err) {
      console.warn('[Socket Auth] Handshake rejected:', err.message);
      return next(new Error('Authentication error: Invalid or expired token'));
    }
  });

  // 2. Connection and Event Handlers
  _io.on('connection', (socket) => {
    const user = socket.user;
    const userId = user.id;
    const role = (user.role || '').toUpperCase();
    console.log(`[Socket] User connected: ${userId} (${role || 'USER'}) [socketId: ${socket.id}]`);

    // Auto-join user-specific room
    socket.join(`user:${userId}`);
    // Readable from RemoteSocket too, so grants.changed can re-sync rooms.
    // An optional handshake `organizationId` only narrows the orgs (NEW-86).
    const selector = socket.handshake.auth?.organizationId;
    socket.data.tenantSelector = typeof selector === 'string' && selector ? selector : null;

    // Staff rooms (NEW-86): derived on the server from the user's verified
    // relationships, not from the token's organizationId claim (team tokens carry
    // none). Tenant room per org they are staff of, plus branch / org rooms
    // from live assignments (NEW-84). Re-synced on grants.changed.
    syncTenantRooms(socket, userId, socket.data.tenantSelector).catch((err) =>
      console.warn('[Socket] Room sync failed:', err.message)
    );

    // NEW-320: platform administrators share one room for the review queue (`review_queue_updated`). The role is
    // read from the database, not only the token, so a demoted administrator's still-valid token does not join.
    if (role === 'PLATFORM_ADMIN') {
      joinPlatformAdminRoom(socket, userId).catch((err) =>
        console.warn('[Socket] Admin room join failed:', err.message)
      );
    }

    // Join a conversation room: only one this user is part of (RT-04).
    socket.on('join_conversation', async (payload, callback) => {
      const conversationId = payload?.conversationId;
      const ack = typeof callback === 'function' ? callback : () => {};
      try {
        const access = await authorizeConversation(user, conversationId);
        if (!access) {
          console.warn(`[Socket] ${userId} denied join for conversation:${conversationId}`);
          return ack({ success: false, error: 'Conversation not found' });
        }
        socket.join(conversationRoom(conversationId));
        return ack({ success: true });
      } catch (err) {
        console.warn('[Socket join_conversation error]:', err.message);
        return ack({ success: false, error: 'Conversation not found' });
      }
    });

    // Leave conversation room
    socket.on('leave_conversation', (payload) => {
      const conversationId = payload?.conversationId;
      if (!conversationId) return;
      socket.leave(conversationRoom(conversationId));
    });

    // Real-time message dispatch
    socket.on('send_message', async (payload, callback) => {
      try {
        const { conversationId, text, tempId } = payload || {};
        const clientMessageId = payload?.clientMessageId;
        if (!conversationId || !text || !text.trim()) {
          if (typeof callback === 'function') {
            return callback({ success: false, error: 'conversationId and text required' });
          }
          return;
        }

        const inboxService = require('../services/inbox.service');

        // The conversation's own tenant is never borrowed: the sender must
        // belong to it (RT-04).
        const access = await authorizeConversation(user, conversationId);
        if (!access) {
          if (typeof callback === 'function') {
            return callback({ success: false, error: 'Conversation not found' });
          }
          return;
        }

        let messageRecord;
        if (access.side === 'HOST') {
          messageRecord = await inboxService.replyToInquiry(
            conversationId,
            userId,
            text.trim(),
            access.conversation.organizationId,
            { tempId, clientMessageId }
          );
        } else {
          // Reply as user/traveler
          messageRecord = await inboxService.replyAsUser(
            conversationId,
            userId,
            text.trim(),
            { tempId, clientMessageId }
          );
        }

        const messageData = {
          id: messageRecord.id,
          conversationId: messageRecord.conversationId,
          senderId: messageRecord.senderId,
          senderType: messageRecord.senderType,
          text: messageRecord.text,
          isRead: messageRecord.isRead,
          createdAt: messageRecord.createdAt,
          tempId: tempId || null,
          clientMessageId: messageRecord.clientMessageId || null,
        };

        // Note: inboxService already broadcasts new_message and conversation_updated.
        // Acknowledge the sender via socket callback
        if (typeof callback === 'function') {
          callback({ success: true, message: messageData, tempId });
        }
      } catch (err) {
        console.error('[Socket send_message error]:', err.message);
        if (typeof callback === 'function') {
          // NEW-256: the code tells the app a block (conversation_blocked) or the word filter (content_blocked).
          callback({ success: false, error: err.message, code: err.code || null });
        }
      }
    });

    // Typing indicators: only into a room this socket was allowed to join.
    socket.on('typing_start', (payload) => {
      const conversationId = payload?.conversationId;
      if (!conversationId || !socket.rooms.has(conversationRoom(conversationId))) return;
      socket.to(conversationRoom(conversationId)).emit('user_typing', {
        conversationId,
        userId,
        userName: user.fullName || user.email || 'User',
        isTyping: true,
      });
    });

    socket.on('typing_stop', (payload) => {
      const conversationId = payload?.conversationId;
      if (!conversationId || !socket.rooms.has(conversationRoom(conversationId))) return;
      socket.to(conversationRoom(conversationId)).emit('user_typing', {
        conversationId,
        userId,
        isTyping: false,
      });
    });

    // Real-time read receipt
    socket.on('mark_read', async (payload) => {
      const conversationId = payload?.conversationId;
      if (!conversationId) return;
      try {
        const inboxService = require('../services/inbox.service');
        const access = await authorizeConversation(user, conversationId);
        if (!access) return;
        if (access.side === 'HOST') {
          await inboxService.markInquiryRead(conversationId, access.conversation.organizationId);
        } else {
          await inboxService.markTravelerRead(conversationId, userId);
        }
      } catch (err) {
        console.warn('[Socket mark_read warning]:', err.message);
      }
    });

    socket.on('disconnect', (reason) => {
      console.log(`[Socket] User disconnected: ${userId} (${reason})`);
    });
  });

  console.log('⚡ Socket.IO real-time messaging gateway initialized');
  return _io;
  } catch (initErr) {
    console.warn('[Socket] Socket.IO initialization failed:', initErr.message);
    _io = null;
    return null;
  }
};

/**
 * Get active io instance.
 */
const getIO = () => {
  return _io;
};

/** NEW-320: emit to every connected platform administrator (CMS review queue, organization pages). */
const emitToPlatformAdmins = (event, data) => {
  if (!_io) return;
  _io.to(PLATFORM_ADMIN_ROOM).emit(event, data);
};

/**
 * Emit event to a specific user across all their devices.
 */
const emitToUser = (userId, event, data) => {
  if (!_io || !userId) return;
  _io.to(`user:${userId}`).emit(event, data);
};

/**
 * The rooms that make up one branch's staff audience (NEW-84): that branch's
 * room, the tenant's org-wide room, and the tenant owner via their user room
 * (owners hold no branch rooms). Without a branchId there is nothing to scope
 * by, so it is the whole tenant room.
 */
const branchAudienceRooms = async (organizationId, branchId) => {
  if (!branchId) return [`organization:${organizationId}`]; // nothing to scope by
  const rooms = [branchRoom(organizationId, branchId), orgRoom(organizationId)];
  try {
    const { Tenant } = require('../models/platform');
    const tenant = await Tenant.findByPk(organizationId, { attributes: ['ownerUserId'] });
    if (tenant && tenant.ownerUserId) rooms.push(`user:${tenant.ownerUserId}`);
  } catch (_) {
    // Owner lookup failed: branch and org rooms still get the event.
  }
  return rooms;
};

/**
 * Emit to the staff of one branch. One emit, so a socket in two of the
 * audience rooms gets the event once.
 */
const emitToBranch = async (organizationId, branchId, event, data) => {
  if (!_io || !organizationId) return;
  _io.to(await branchAudienceRooms(organizationId, branchId)).emit(event, data);
};

/**
 * Re-sync the branch rooms of every live socket of a user (their grants just
 * changed). Each socket is re-derived from the user's verified orgs (NEW-86).
 */
const refreshBranchRooms = async (userId) => {
  if (!_io || !userId) return;
  const sockets = await _io.in(`user:${userId}`).fetchSockets();
  await Promise.all(
    sockets.map((s) =>
      syncTenantRooms(s, userId, s.data?.tenantSelector || null).catch((err) =>
        console.warn('[Socket] Room refresh failed:', err.message)
      )
    )
  );
};

/**
 * Emit event to all sockets in an active conversation room.
 */
const emitToConversation = (conversationId, event, data) => {
  if (!_io || !conversationId) return;
  _io.to(`conversation:${conversationId}`).emit(event, data);
};

/**
 * Emit event to all host staff/owner of a tenant.
 */
const emitToTenant = (organizationId, event, data) => {
  if (!_io || !organizationId) return;
  _io.to(`organization:${organizationId}`).emit(event, data);
};

/**
 * Broadcast conversation preview updates (e.g. on new message via REST or Socket).
 */
const emitConversationUpdated = async (conversationId, extraData = {}) => {
  if (!_io || !conversationId) return;
  try {
    const { Conversation } = require('../models/platform');
    const conv = await Conversation.findByPk(conversationId);
    if (!conv) return;

    const payload = {
      conversationId: conv.id,
      lastMessageText: extraData.lastMessageText || conv.lastMessageText,
      lastMessageAt: extraData.lastMessageAt || conv.lastMessageAt,
      unreadCountUser: conv.unreadCountUser,
      unreadCountHost: conv.unreadCountHost,
      type: conv.type,
      ...extraData,
    };

    // One emit to: the conversation room, the traveler, and the staff of the
    // conversation's branch (branch room, org-wide room, owner; NEW-84b). A
    // socket in several of these gets the event once.
    const rooms = [`conversation:${conversationId}`];
    if (conv.userId) rooms.push(`user:${conv.userId}`);
    if (conv.organizationId) rooms.push(...(await branchAudienceRooms(conv.organizationId, conv.branchId)));
    _io.to(rooms).emit('conversation_updated', payload);
  } catch (err) {
    console.warn('[Socket emitConversationUpdated warning]:', err.message);
  }
};

const close = async () => {
  if (_io) {
    try {
      await new Promise((resolve) => _io.close(resolve));
    } catch (err) {
      console.warn('[Socket] Error closing socket gateway:', err.message);
    }
    _io = null;
  }
};

module.exports = {
  init,
  close,
  getIO,
  emitToPlatformAdmins,
  joinPlatformAdminRoom,
  PLATFORM_ADMIN_ROOM,
  emitToUser,
  emitToConversation,
  emitToTenant,
  emitToBranch,
  refreshBranchRooms,
  emitConversationUpdated,
};
