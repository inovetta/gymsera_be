const { DataTypes } = require('sequelize');

/** Routing index only. Family services remain the authority for ownership. */
module.exports = (sequelize) => sequelize.define('UserFamilyTenantLink', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  userId: { field: 'user_id', type: DataTypes.UUID, allowNull: false },
  organizationId: { field: 'organization_id', type: DataTypes.UUID, allowNull: false },
  targetType: { field: 'target_type', type: DataTypes.ENUM('ORGANIZATION', 'FAMILY', 'INVITATION'), allowNull: false },
  targetId: { field: 'target_id', type: DataTypes.UUID, allowNull: false },
}, {
  tableName: 'user_family_tenant_links', underscored: true, timestamps: true,
  indexes: [
    { name: 'user_family_tenant_entity_uq', unique: true, fields: ['user_id', 'target_type', 'target_id'] },
    { name: 'user_family_tenant_user_org', fields: ['user_id', 'organization_id', 'target_type', 'created_at'] },
    { name: 'user_family_tenant_org_type', fields: ['organization_id', 'target_type', 'target_id'] },
  ],
});
