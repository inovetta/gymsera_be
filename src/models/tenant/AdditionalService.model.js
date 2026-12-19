const { DataTypes } = require('sequelize');
module.exports = (sequelize) => sequelize.define('AdditionalService', {
  id: { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 },
  branchId: { field: 'branch_id', type: DataTypes.UUID, allowNull: false },
  name: { type: DataTypes.STRING(160), allowNull: false },
  description: { type: DataTypes.TEXT, allowNull: true },
  serviceType: { field: 'service_type', type: DataTypes.STRING(32), allowNull: false },
  visibility: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'PUBLIC' },
  status: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'ACTIVE' },
  createdBy: { field: 'created_by', type: DataTypes.UUID, allowNull: true },
  updatedBy: { field: 'updated_by', type: DataTypes.UUID, allowNull: true },
}, { tableName: 'additional_services', underscored: true, timestamps: true });
