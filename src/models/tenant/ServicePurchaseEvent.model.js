const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('ServicePurchaseEvent', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  purchaseId: { field: 'purchase_id', type: DataTypes.UUID, allowNull: false },
  eventType: { field: 'event_type', type: DataTypes.STRING(32), allowNull: false },
  quantity: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  reason: { type: DataTypes.STRING(500), allowNull: true },
  actorUserId: { field: 'actor_user_id', type: DataTypes.UUID, allowNull: true },
  beforeBalance: { field: 'before_balance', type: DataTypes.INTEGER, allowNull: true },
  afterBalance: { field: 'after_balance', type: DataTypes.INTEGER, allowNull: true },
  idempotencyKey: { field: 'idempotency_key', type: DataTypes.STRING(128), allowNull: true },
}, { tableName: 'service_purchase_events', underscored: true, timestamps: true, updatedAt: false });
