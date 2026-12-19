const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('ReferralPartner', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  businessId: { field: 'business_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: true },
  userId: { field: 'user_id', type: DataTypes.UUID, allowNull: true },
  memberId: { field: 'member_id', type: DataTypes.UUID, allowNull: true },
  status: { type: DataTypes.ENUM('ACTIVE', 'SUSPENDED', 'ENDED'), allowNull: false, defaultValue: 'ACTIVE' },
  discountOverrideType: { field: 'discount_override_type', type: DataTypes.ENUM('PERCENT', 'FIXED_AMOUNT'), allowNull: true },
  discountOverrideValue: { field: 'discount_override_value', type: DataTypes.DECIMAL(12, 2), allowNull: true },
  discountOverrideMaxAmount: { field: 'discount_override_max_amount', type: DataTypes.DECIMAL(12, 2), allowNull: true },
  totalLimit: { field: 'total_limit', type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  yearlyLimit: { field: 'yearly_limit', type: DataTypes.INTEGER.UNSIGNED, allowNull: true },
  validUntil: { field: 'valid_until', type: DataTypes.DATEONLY, allowNull: true },
  notes: { type: DataTypes.TEXT, allowNull: true },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: false },
}, { tableName: 'referral_partners', underscored: true, timestamps: true });
