const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('MembershipReminder', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  subscriptionId: { field: 'subscription_id', type: DataTypes.UUID, allowNull: false, unique: true },
  userId: { field: 'user_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  daysBefore: { field: 'days_before', type: DataTypes.INTEGER, allowNull: false },
  remindAt: { field: 'remind_at', type: DataTypes.DATE, allowNull: false },
  endDate: { field: 'end_date', type: DataTypes.DATEONLY, allowNull: false },
  sentAt: { field: 'sent_at', type: DataTypes.DATE, allowNull: true },
  status: { type: DataTypes.ENUM('SCHEDULED', 'SENT', 'CANCELLED'), allowNull: false, defaultValue: 'SCHEDULED' },
}, {
  tableName: 'membership_reminders', underscored: true, timestamps: true,
  indexes: [{ fields: ['status', 'remind_at'], name: 'membership_reminders_due' }],
});
