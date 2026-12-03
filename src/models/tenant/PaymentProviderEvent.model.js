const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('PaymentProviderEvent', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  provider: { type: DataTypes.STRING(50), allowNull: false },
  providerEventId: { type: DataTypes.STRING(200), allowNull: false },
  paymentId: { type: DataTypes.UUID, allowNull: true },
  status: { type: DataTypes.STRING(40), allowNull: false },
  payloadHash: { type: DataTypes.STRING(128), allowNull: true },
  receivedAt: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
  outcome: { type: DataTypes.STRING(40), allowNull: false, defaultValue: 'RECORDED' },
}, {
  tableName: 'payment_provider_events', underscored: true, timestamps: true,
  indexes: [{ unique: true, fields: ['provider', 'provider_event_id'] }],
});
