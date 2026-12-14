const authService = require('../services/auth.service');
const { sendSuccess, createError } = require('../utils/response.utils');

// ── Register ──────────────────────────────────────────────────────────────────
const register = async (req, res, next) => {
  try {
    const result = await authService.register(req.body);
    return sendSuccess(
      res,
      result,
      'Registration successful. Please check your email for the OTP verification code.',
      201
    );
  } catch (err) {
    next(err);
  }
};

// ── OTP Verify ────────────────────────────────────────────────────────────────
const verifyOtp = async (req, res, next) => {
  try {
    const result = await authService.verifyOtp(
      req.body,
      req.ip,
      req.headers['user-agent']
    );
    return sendSuccess(res, result, 'Email verified successfully. Welcome to GymsEra!');
  } catch (err) {
    next(err);
  }
};

// ── OTP Resend ────────────────────────────────────────────────────────────────
const resendOtp = async (req, res, next) => {
  try {
    const result = await authService.resendOtp(req.body);
    return sendSuccess(res, null, result.message);
  } catch (err) {
    next(err);
  }
};

// ── Login ─────────────────────────────────────────────────────────────────────
const login = async (req, res, next) => {
  try {
    const result = await authService.login(
      req.body,
      req.ip,
      req.headers['user-agent']
    );
    return sendSuccess(res, result, 'Login successful');
  } catch (err) {
    // If the user exists but is unverified the service attaches `pendingOtp`
    // instead of returning a generic 403. Return success:false with OTP meta.
    if (err.pendingOtp) {
      return res.status(403).json({
        success: false,
        message: err.message,
        data: err.pendingOtp,
      });
    }
    next(err);
  }
};

// ── Google Social Login ───────────────────────────────────────────────────────
const googleLogin = async (req, res, next) => {
  try {
    const result = await authService.googleLogin(
      req.body,
      req.ip,
      req.headers['user-agent']
    );
    return sendSuccess(res, result, 'Google login successful');
  } catch (err) {
    next(err);
  }
};

// ── Google Social Login — CMS management portal only ─────────────────────────
// `staffOnly: true` is fixed here, server-side, never client-supplied — a
// request body can't opt into or out of it. That's what actually makes this
// "staff-only": which ROUTE you hit decides the rule, not a flag the CMS's
// own client happens to send. See auth.service.js#googleLogin.
const googleLoginStaff = async (req, res, next) => {
  try {
    const result = await authService.googleLogin(
      req.body,
      req.ip,
      req.headers['user-agent'],
      { staffOnly: true }
    );
    return sendSuccess(res, result, 'Google login successful');
  } catch (err) {
    next(err);
  }
};

// ── Apple Social Login ────────────────────────────────────────────────────────
const appleLogin = async (req, res, next) => {
  try {
    const result = await authService.appleLogin(
      req.body,
      req.ip,
      req.headers['user-agent']
    );
    return sendSuccess(res, result, 'Apple login successful');
  } catch (err) {
    next(err);
  }
};

// ── Refresh Token ─────────────────────────────────────────────────────────────
const refreshToken = async (req, res, next) => {
  try {
    const { refreshToken: token } = req.body;
    const result = await authService.refreshTokens(
      token,
      req.ip,
      req.headers['user-agent']
    );
    return sendSuccess(res, result, 'Token refreshed successfully');
  } catch (err) {
    next(err);
  }
};

// ── Password Reset — Request ──────────────────────────────────────────────────
const passwordResetRequest = async (req, res, next) => {
  try {
    const result = await authService.passwordResetRequest(req.body);
    return sendSuccess(res, null, result.message);
  } catch (err) {
    next(err);
  }
};

// ── Password Reset — Confirm ──────────────────────────────────────────────────
const passwordResetConfirm = async (req, res, next) => {
  try {
    const result = await authService.passwordResetConfirm(req.body);
    return sendSuccess(res, null, result.message);
  } catch (err) {
    next(err);
  }
};

const confirmContactClaim = async (req, res, next) => {
  try {
    const result = await require('../services/contactless-member.service').confirm({
      tenantDb: req.tenantDb || null,
      code: req.body.code,
      email: req.body.email,
      actorUserId: req.user.sub || req.user.id,
    });
    return sendSuccess(res, result, 'Member contact confirmed');
  } catch (err) { next(err); }
};

// ── GET /auth/me — full DB profile lookup ─────────────────────────────────────
const me = async (req, res, next) => {
  try {
    const profile = await authService.getMe(req.user.sub);
    return sendSuccess(res, profile, 'Profile retrieved successfully');
  } catch (err) {
    next(err);
  }
};

// ── GET /auth/tenant-invitations/verify (AUTH-09) ─────────────────────────────
const verifyTenantInvitation = async (req, res, next) => {
  try {
    const { token } = req.query;
    const result = await authService.verifyTenantInvitation(token);
    return sendSuccess(res, result, 'Invitation token is valid');
  } catch (err) {
    next(err);
  }
};

// ── POST /auth/tenant-invitations/accept (AUTH-09) ────────────────────────────
const acceptTenantInvitation = async (req, res, next) => {
  try {
    const result = await authService.acceptTenantInvitation(
      req.body,
      req.user,
      req.ip,
      req.headers['user-agent']
    );
    return sendSuccess(res, result, 'Tenant invitation accepted successfully');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /auth/logout (AUTH-02)
 */
const logout = async (req, res, next) => {
  try {
    const { refreshToken } = req.body || {};
    const userId = req.user?.id || req.user?.sub;

    if (refreshToken) {
      await authService.revokeRefreshToken(refreshToken);
    } else if (userId) {
      await authService.revokeAllSessions(userId);
    }

    return sendSuccess(res, null, 'Logged out successfully');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /auth/sessions (AUTH-02)
 */
const getSessions = async (req, res, next) => {
  try {
    const userId = req.user.id || req.user.sub;
    const sessions = await authService.getUserSessions(userId);
    return sendSuccess(res, { sessions });
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /auth/sessions/:id (AUTH-02)
 */
const revokeSession = async (req, res, next) => {
  try {
    const userId = req.user.id || req.user.sub;
    const { id } = req.params;
    await authService.revokeSession(userId, id);
    return sendSuccess(res, null, 'Session revoked successfully');
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /auth/sessions (AUTH-02)
 */
const revokeAllSessions = async (req, res, next) => {
  try {
    const userId = req.user.id || req.user.sub;
    await authService.revokeAllSessions(userId);
    return sendSuccess(res, null, 'All sessions revoked successfully');
  } catch (err) {
    next(err);
  }
};

module.exports = {
  register,
  verifyOtp,
  resendOtp,
  login,
  googleLogin,
  googleLoginStaff,
  appleLogin,
  refreshToken,
  logout,
  getSessions,
  revokeSession,
  revokeAllSessions,
  passwordResetRequest,
  passwordResetConfirm,
  confirmContactClaim,
  me,
  verifyTenantInvitation,
  acceptTenantInvitation,
};
