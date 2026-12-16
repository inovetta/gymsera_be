const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('MembershipPriceQuote', {
  quoteId: { field: 'quote_id', type: DataTypes.UUID, primaryKey: true }, userId: { field: 'user_id', type: DataTypes.UUID, allowNull: false }, memberId: { field: 'member_id', type: DataTypes.UUID, allowNull: true },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false }, membershipPlanId: { field: 'membership_plan_id', type: DataTypes.UUID, allowNull: false }, pricingOptionId: { field: 'pricing_option_id', type: DataTypes.UUID, allowNull: false },
  membershipType: { field: 'membership_type', type: DataTypes.ENUM('INDIVIDUAL', 'FAMILY'), allowNull: false }, currency: { type: DataTypes.STRING(3), allowNull: false }, amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  lines: { type: DataTypes.JSON, allowNull: false }, pricingSnapshot: { field: 'pricing_snapshot', type: DataTypes.JSON, allowNull: false }, expiresAt: { field: 'expires_at', type: DataTypes.DATE, allowNull: false },
  consumedAt: { field: 'consumed_at', type: DataTypes.DATE, allowNull: true }, idempotencyKey: { field: 'idempotency_key', type: DataTypes.STRING(128), allowNull: true },
}, { tableName: 'membership_price_quotes', underscored: true, timestamps: true, updatedAt: false });
