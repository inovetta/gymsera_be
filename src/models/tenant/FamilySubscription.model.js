const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('FamilySubscription', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  familyPlanId: { field: 'family_plan_id', type: DataTypes.UUID, allowNull: false },
  primaryUserId: { field: 'primary_user_id', type: DataTypes.UUID, allowNull: false },
  payerUserId: { field: 'payer_user_id', type: DataTypes.UUID, allowNull: false },
  startDate: { field: 'start_date', type: DataTypes.DATEONLY, allowNull: true },
  endDate: { field: 'end_date', type: DataTypes.DATEONLY, allowNull: true },
  status: { type: DataTypes.ENUM('PENDING', 'ACTIVE', 'FROZEN', 'EXPIRED', 'CANCELLED'), allowNull: false, defaultValue: 'PENDING' },
  quoteId: { field: 'quote_id', type: DataTypes.UUID, allowNull: true },
  paymentId: { field: 'payment_id', type: DataTypes.UUID, allowNull: true },
  invoiceId: { field: 'invoice_id', type: DataTypes.UUID, allowNull: true },
  priceSnapshot: { field: 'price_snapshot', type: DataTypes.JSON, allowNull: false },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true },
  updatedBy: { field: 'updated_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'family_subscriptions', underscored: true, timestamps: true, indexes: [{ name: 'ix_family_subscriptions_branch_status', fields: ['branch_id', 'status'] }, { name: 'ix_family_subscriptions_primary_status', fields: ['primary_user_id', 'status'] }, { name: 'ix_family_subscriptions_payer_status', fields: ['payer_user_id', 'status'] }, { name: 'ix_family_subscriptions_plan', fields: ['family_plan_id'] }] });
