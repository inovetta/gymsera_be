const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('ReferralProgramme', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  businessId: { field: 'business_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: true },
  scopeKey: { field: 'scope_key', type: DataTypes.STRING(80), allowNull: false, unique: true },
  enabled: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  defaultDiscountType: { field: 'default_discount_type', type: DataTypes.ENUM('PERCENT', 'FIXED_AMOUNT'), allowNull: false },
  defaultDiscountValue: { field: 'default_discount_value', type: DataTypes.DECIMAL(12, 2), allowNull: false },
  maxDiscountAmount: { field: 'max_discount_amount', type: DataTypes.DECIMAL(12, 2), allowNull: true },
  totalLimit: { field: 'total_limit', type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  yearlyLimit: { field: 'yearly_limit', type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  invitationValidityDays: { field: 'invitation_validity_days', type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 14 },
  eligiblePricingOptionIds: { field: 'eligible_pricing_option_ids', type: DataTypes.JSON, allowNull: true },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true },
  updatedBy: { field: 'updated_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'referral_programmes', underscored: true, timestamps: true });
