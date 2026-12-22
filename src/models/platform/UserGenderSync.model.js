const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('UserGenderSync', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  userId: { type: DataTypes.UUID, allowNull: false, field: 'user_id' },
  organizationId: { type: DataTypes.UUID, allowNull: false, field: 'organization_id' },
  targetGender: { type: DataTypes.ENUM('MALE', 'FEMALE', 'OTHER'), allowNull: true, field: 'target_gender' },
  previousTenantGender: { type: DataTypes.ENUM('MALE', 'FEMALE', 'OTHER'), allowNull: true, field: 'previous_tenant_gender' },
  status: { type: DataTypes.ENUM('PENDING', 'PROCESSING', 'DONE', 'FAILED'), allowNull: false, defaultValue: 'PENDING' },
  version: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, defaultValue: 1 },
  leaseUntil: { type: DataTypes.DATE, allowNull: true, field: 'lease_until' },
  leaseToken: { type: DataTypes.UUID, allowNull: true, field: 'lease_token' },
  attempts: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  lastError: { type: DataTypes.ENUM('TENANT_UNAVAILABLE', 'TENANT_SYNC_FAILED'), allowNull: true, field: 'last_error' },
}, {
  tableName: 'user_gender_sync', underscored: true,
  indexes: [
    { name: 'user_gender_sync_user_tenant_uq', unique: true, fields: ['user_id', 'organization_id'] },
    { name: 'user_gender_sync_claim_lease', fields: ['status', 'lease_until', 'updated_at'] },
  ],
});
