const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('ServicePurchase', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  userId: { field: 'user_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  serviceId: { field: 'service_id', type: DataTypes.UUID, allowNull: false },
  optionId: { field: 'option_id', type: DataTypes.UUID, allowNull: false },
  trainerId: { field: 'trainer_id', type: DataTypes.UUID, allowNull: true },
  quoteId: { field: 'quote_id', type: DataTypes.UUID, allowNull: false },
  amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  currency: { type: DataTypes.STRING(3), allowNull: false },
  status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'PENDING' },
  periodStart: { field: 'period_start', type: DataTypes.DATEONLY, allowNull: true },
  periodEnd: { field: 'period_end', type: DataTypes.DATEONLY, allowNull: true },
  remainingSessions: { field: 'remaining_sessions', type: DataTypes.INTEGER, allowNull: true },
  snapshot: { type: DataTypes.JSON, allowNull: false },
  paymentId: { field: 'payment_id', type: DataTypes.UUID, allowNull: true },
  invoiceId: { field: 'invoice_id', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'service_purchases', underscored: true, timestamps: true });
