const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('AdditionalServiceOption', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  serviceId: { field: 'service_id', type: DataTypes.UUID, allowNull: false },
  trainerId: { field: 'trainer_id', type: DataTypes.UUID, allowNull: true },
  label: { type: DataTypes.STRING(160), allowNull: false },
  durationType: { field: 'duration_type', type: DataTypes.STRING(24), allowNull: true },
  durationValue: { field: 'duration_value', type: DataTypes.INTEGER, allowNull: true },
  price: { type: DataTypes.DECIMAL(12, 2), allowNull: false },
  currency: { type: DataTypes.STRING(3), allowNull: false },
  sessionCount: { field: 'session_count', type: DataTypes.INTEGER, allowNull: true },
  effectiveFrom: { field: 'effective_from', type: DataTypes.DATEONLY, allowNull: true },
  effectiveTo: { field: 'effective_to', type: DataTypes.DATEONLY, allowNull: true },
  status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'ACTIVE' },
  identityKey: { field: 'identity_key', type: DataTypes.STRING(64), allowNull: true },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true },
  updatedBy: { field: 'updated_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'additional_service_options', underscored: true, timestamps: true });
