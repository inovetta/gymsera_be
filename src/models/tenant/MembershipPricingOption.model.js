const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('MembershipPricingOption', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 }, membershipPlanId: { field: 'membership_plan_id', type: DataTypes.UUID, allowNull: false },
  durationUnit: { field: 'duration_unit', type: DataTypes.ENUM('DAY', 'WEEK', 'MONTH', 'YEAR'), allowNull: false }, durationValue: { field: 'duration_value', type: DataTypes.INTEGER, allowNull: false },
  membershipType: { field: 'membership_type', type: DataTypes.ENUM('INDIVIDUAL', 'FAMILY'), allowNull: false }, label: { type: DataTypes.STRING(120), allowNull: false },
  price: { type: DataTypes.DECIMAL(12, 2), allowNull: false }, maxDiscountAmount: { field: 'max_discount_amount', type: DataTypes.DECIMAL(12, 2), allowNull: true }, status: { type: DataTypes.ENUM('DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED'), allowNull: false },
  effectiveFrom: { field: 'effective_from', type: DataTypes.DATEONLY, allowNull: true }, effectiveTo: { field: 'effective_to', type: DataTypes.DATEONLY, allowNull: true },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true }, updatedBy: { field: 'updated_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'membership_pricing_options', underscored: true, timestamps: true });
