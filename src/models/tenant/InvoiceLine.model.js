const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('InvoiceLine', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 }, invoiceId: { field: 'invoice_id', type: DataTypes.UUID, allowNull: false }, type: { type: DataTypes.STRING(32), allowNull: false },
  description: { type: DataTypes.STRING(500), allowNull: false }, quantity: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 1 }, unitAmount: { field: 'unit_amount', type: DataTypes.DECIMAL(12, 2), allowNull: false }, amount: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  currency: { type: DataTypes.STRING(3), allowNull: false }, snapshot: { type: DataTypes.JSON, allowNull: true },
}, { tableName: 'invoice_lines', underscored: true, timestamps: true, updatedAt: false });
