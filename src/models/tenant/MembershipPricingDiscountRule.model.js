const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('MembershipPricingDiscountRule', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 }, pricingOptionId: { field: 'pricing_option_id', type: DataTypes.UUID, allowNull: false },
  kind: { type: DataTypes.ENUM('PERCENT', 'FIXED'), allowNull: false }, value: { type: DataTypes.DECIMAL(12, 2), allowNull: false }, eligibility: { type: DataTypes.JSON, allowNull: false },
  priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 }, status: { type: DataTypes.ENUM('ACTIVE', 'INACTIVE'), allowNull: false, defaultValue: 'ACTIVE' }, createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'membership_pricing_discount_rules', underscored: true, timestamps: true });
