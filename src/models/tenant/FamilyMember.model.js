const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('FamilyMember', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  familySubscriptionId: { field: 'family_subscription_id', type: DataTypes.UUID, allowNull: false },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  slotNumber: { field: 'slot_number', type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  userId: { field: 'user_id', type: DataTypes.UUID, allowNull: true },
  contactlessMemberId: { field: 'contactless_member_id', type: DataTypes.UUID, allowNull: true },
  relationship: { type: DataTypes.STRING(40), allowNull: false },
  state: { type: DataTypes.ENUM('INVITED', 'ACCEPTED', 'DECLINED', 'EXPIRED', 'DESK_CONSENTED', 'NEEDS_DESK_COMPLETION', 'READY', 'ACTIVE', 'REMOVED', 'REPLACED'), allowNull: false },
  memberSubscriptionId: { field: 'member_subscription_id', type: DataTypes.UUID, allowNull: true },
  acceptedAt: { field: 'accepted_at', type: DataTypes.DATE, allowNull: true },
  addedAt: { field: 'added_at', type: DataTypes.DATE, allowNull: true },
  removedAt: { field: 'removed_at', type: DataTypes.DATE, allowNull: true },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true },
  updatedBy: { field: 'updated_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'family_members', underscored: true, timestamps: true, indexes: [{ name: 'uq_family_members_slot', unique: true, fields: ['family_subscription_id', 'slot_number'] }, { name: 'ix_family_members_subscription_state', fields: ['family_subscription_id', 'state'] }, { name: 'ix_family_members_branch_state', fields: ['branch_id', 'state'] }, { name: 'ix_family_members_user_state', fields: ['user_id', 'state'] }, { name: 'ix_family_members_subscription', fields: ['member_subscription_id'] }] });
