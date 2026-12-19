const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('ReferralEvent', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  businessId: { field: 'business_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: true },
  partnerId: { field: 'partner_id', type: DataTypes.UUID, allowNull: true },
  invitationId: { field: 'invitation_id', type: DataTypes.UUID, allowNull: true },
  eventType: { field: 'event_type', type: DataTypes.STRING(40), allowNull: false },
  actorId: { field: 'actor_id', type: DataTypes.UUID, allowNull: true },
  reason: { type: DataTypes.TEXT, allowNull: true },
  metadata: { type: DataTypes.JSON, allowNull: true },
}, { tableName: 'referral_events', underscored: true, timestamps: true, updatedAt: false });
