const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('MemberContactClaim', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  memberUserId: { type: DataTypes.UUID, allowNull: false, field: 'member_user_id' },
  organizationId: { type: DataTypes.UUID, allowNull: false, field: 'organization_id' },
  targetUserId: { type: DataTypes.UUID, allowNull: true, field: 'target_user_id' },
  email: { type: DataTypes.STRING(150), allowNull: false },
  codeHash: { type: DataTypes.STRING(128), allowNull: false, field: 'code_hash' },
  delivery: { type: DataTypes.ENUM('EMAIL', 'PRINTED', 'ACCOUNT_CONFIRMATION'), allowNull: false },
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  maxAttempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 5, field: 'max_attempts' },
  expiresAt: { type: DataTypes.DATE, allowNull: false, field: 'expires_at' },
  usedAt: { type: DataTypes.DATE, allowNull: true, field: 'used_at' },
  createdBy: { type: DataTypes.UUID, allowNull: true, field: 'created_by' },
}, {
  tableName: 'member_contact_claims', underscored: true, timestamps: true,
  indexes: [{ fields: ['member_user_id', 'organization_id', 'used_at'] }, { fields: ['email', 'created_at'] }],
});
