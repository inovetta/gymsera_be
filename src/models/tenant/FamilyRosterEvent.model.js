const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('FamilyRosterEvent', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  familySubscriptionId: { field: 'family_subscription_id', type: DataTypes.UUID, allowNull: false },
  familyMemberId: { field: 'family_member_id', type: DataTypes.UUID, allowNull: true },
  actorUserId: { field: 'actor_user_id', type: DataTypes.UUID, allowNull: false },
  action: { type: DataTypes.STRING(40), allowNull: false },
  reason: { type: DataTypes.STRING(500), allowNull: true },
  oldMemberSubscriptionId: { field: 'old_member_subscription_id', type: DataTypes.UUID, allowNull: true },
  newMemberSubscriptionId: { field: 'new_member_subscription_id', type: DataTypes.UUID, allowNull: true },
  quoteId: { field: 'quote_id', type: DataTypes.UUID, allowNull: true },
  priceImpactSnapshot: { field: 'price_impact_snapshot', type: DataTypes.JSON, allowNull: true },
  consentId: { field: 'consent_id', type: DataTypes.UUID, allowNull: true },
  occurredAt: { field: 'occurred_at', type: DataTypes.DATE, allowNull: false },
}, { tableName: 'family_roster_events', underscored: true, timestamps: true, updatedAt: false, indexes: [{ name: 'ix_family_roster_events_family_time', fields: ['family_subscription_id', 'occurred_at'] }, { name: 'ix_family_roster_events_member_time', fields: ['family_member_id', 'occurred_at'] }, { name: 'ix_family_roster_events_actor_time', fields: ['actor_user_id', 'occurred_at'] }] });
