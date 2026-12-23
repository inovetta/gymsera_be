const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('FamilyInvitation', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  familySubscriptionId: { field: 'family_subscription_id', type: DataTypes.UUID, allowNull: false },
  familyMemberId: { field: 'family_member_id', type: DataTypes.UUID, allowNull: false },
  tokenHash: { field: 'token_hash', type: DataTypes.STRING(64), allowNull: true, unique: true },
  contactHash: { field: 'contact_hash', type: DataTypes.STRING(64), allowNull: true },
  contactType: { field: 'contact_type', type: DataTypes.ENUM('MOBILE', 'EMAIL'), allowNull: false },
  recipientUserId: { field: 'recipient_user_id', type: DataTypes.UUID, allowNull: true },
  status: { type: DataTypes.ENUM('INVITED', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'REMOVED'), allowNull: false, defaultValue: 'INVITED' },
  expiresAt: { field: 'expires_at', type: DataTypes.DATE, allowNull: false },
  acceptedAt: { field: 'accepted_at', type: DataTypes.DATE, allowNull: true },
  acceptedByUserId: { field: 'accepted_by_user_id', type: DataTypes.UUID, allowNull: true },
  revokedAt: { field: 'revoked_at', type: DataTypes.DATE, allowNull: true },
  invitedByUserId: { field: 'invited_by_user_id', type: DataTypes.UUID, allowNull: false },
}, { tableName: 'family_invitations', underscored: true, timestamps: true, indexes: [{ name: 'ix_family_invitations_family_expiry', fields: ['family_subscription_id', 'expires_at'] }, { name: 'ix_family_invitations_member_status', fields: ['family_member_id', 'status'] }, { name: 'ix_family_invitations_recipient_expiry', fields: ['recipient_user_id', 'status', 'expires_at', 'id', 'created_at'] }] });
