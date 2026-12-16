const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('ServicePriceQuote', {
  quoteId: { field: 'quote_id', type: DataTypes.UUID, primaryKey: true },
  userId: { field: 'user_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  serviceId: { field: 'service_id', type: DataTypes.UUID, allowNull: false },
  optionId: { field: 'option_id', type: DataTypes.UUID, allowNull: false },
  quantity: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
  amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  currency: { type: DataTypes.STRING(3), allowNull: false },
  lines: { type: DataTypes.JSON, allowNull: false },
  pricingSnapshot: { field: 'pricing_snapshot', type: DataTypes.JSON, allowNull: false },
  expiresAt: { field: 'expires_at', type: DataTypes.DATE, allowNull: false },
  consumedAt: { field: 'consumed_at', type: DataTypes.DATE, allowNull: true },
  idempotencyKey: { field: 'idempotency_key', type: DataTypes.STRING(128), allowNull: true },
}, { tableName: 'service_price_quotes', underscored: true, timestamps: true, createdAt: 'createdAt', updatedAt: false });
