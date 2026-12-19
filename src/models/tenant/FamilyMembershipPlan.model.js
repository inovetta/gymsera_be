const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('FamilyMembershipPlan', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  pricingOptionId: { field: 'pricing_option_id', type: DataTypes.UUID, allowNull: false },
  name: { type: DataTypes.STRING(160), allowNull: false },
  capacity: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  minMembers: { field: 'min_members', type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  maxMembers: { field: 'max_members', type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  pricingMethod: { field: 'pricing_method', type: DataTypes.ENUM('PERCENT_BY_SIZE', 'FIXED_PACKAGE_BY_SIZE_AND_DURATION', 'PRIMARY_PLUS_PER_ADDITIONAL'), allowNull: false },
  pricingRules: { field: 'pricing_rules', type: DataTypes.JSON, allowNull: false },
  allowUnderfilledActivation: { field: 'allow_underfilled_activation', type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  status: { type: DataTypes.ENUM('DRAFT', 'ACTIVE', 'INACTIVE'), allowNull: false, defaultValue: 'DRAFT' },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true },
  updatedBy: { field: 'updated_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'family_membership_plans', underscored: true, timestamps: true, indexes: [{ name: 'ix_family_plans_branch_status', fields: ['branch_id', 'status'] }, { name: 'ix_family_plans_pricing_option', fields: ['pricing_option_id'] }] });
