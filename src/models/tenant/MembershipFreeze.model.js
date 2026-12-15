const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('MembershipFreeze', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  subscriptionId: { field: 'subscription_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  source: { type: DataTypes.ENUM('MEMBER', 'STAFF', 'LEGACY'), allowNull: false },
  requestedBy: { field: 'requested_by', type: DataTypes.UUID, allowNull: true },
  requestedAt: { field: 'requested_at', type: DataTypes.DATE, allowNull: false },
  startDate: { field: 'start_date', type: DataTypes.DATEONLY, allowNull: false },
  requestedDays: { field: 'requested_days', type: DataTypes.INTEGER, allowNull: false },
  approvedDays: { field: 'approved_days', type: DataTypes.INTEGER, allowNull: true },
  actualDays: { field: 'actual_days', type: DataTypes.INTEGER, allowNull: true },
  reason: { type: DataTypes.STRING(500), allowNull: false },
  status: { type: DataTypes.ENUM('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'ENDED_EARLY', 'COMPLETED', 'CANCELLED'), allowNull: false },
  reviewedBy: { field: 'reviewed_by', type: DataTypes.UUID, allowNull: true },
  reviewedAt: { field: 'reviewed_at', type: DataTypes.DATE, allowNull: true },
  reviewNote: { field: 'review_note', type: DataTypes.STRING(500), allowNull: true },
  idempotencyKey: { field: 'idempotency_key', type: DataTypes.STRING(128), allowNull: true, unique: true },
  pendingSubscriptionId: { field: 'pending_subscription_id', type: DataTypes.UUID, allowNull: true },
}, {
  tableName: 'membership_freezes', underscored: true, timestamps: true,
  indexes: [
    { unique: true, fields: ['pending_subscription_id'], name: 'uq_membership_freezes_pending' },
    { fields: ['subscription_id', 'status'], name: 'membership_freezes_subscription_status' },
    { fields: ['branch_id'], name: 'membership_freezes_branch' },
  ],
});
