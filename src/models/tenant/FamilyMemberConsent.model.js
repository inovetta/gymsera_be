const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('FamilyMemberConsent', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  familySubscriptionId: { field: 'family_subscription_id', type: DataTypes.UUID, allowNull: false },
  familyMemberId: { field: 'family_member_id', type: DataTypes.UUID, allowNull: false },
  subjectUserId: { field: 'subject_user_id', type: DataTypes.UUID, allowNull: true },
  contactlessMemberId: { field: 'contactless_member_id', type: DataTypes.UUID, allowNull: true },
  confirmedByUserId: { field: 'confirmed_by_user_id', type: DataTypes.UUID, allowNull: false },
  method: { type: DataTypes.STRING(40), allowNull: false },
  scope: { type: DataTypes.STRING(64), allowNull: false },
  consentTextVersionHash: { field: 'consent_text_version_hash', type: DataTypes.STRING(64), allowNull: false },
  confirmationNote: { field: 'confirmation_note', type: DataTypes.STRING(500), allowNull: false },
  evidenceReference: { field: 'evidence_reference', type: DataTypes.STRING(191), allowNull: true },
  confirmedAt: { field: 'confirmed_at', type: DataTypes.DATE, allowNull: false },
  revokedAt: { field: 'revoked_at', type: DataTypes.DATE, allowNull: true },
  createdByUserId: { field: 'created_by_user_id', type: DataTypes.UUID, allowNull: false },
}, { tableName: 'family_member_consents', underscored: true, timestamps: true, updatedAt: false, indexes: [{ name: 'ix_family_consents_subject_time', fields: ['subject_user_id', 'confirmed_at'] }, { name: 'ix_family_consents_contactless_time', fields: ['contactless_member_id', 'confirmed_at'] }, { name: 'ix_family_consents_family_time', fields: ['family_subscription_id', 'confirmed_at'] }, { name: 'ix_family_consents_actor_time', fields: ['created_by_user_id', 'confirmed_at'] }] });
