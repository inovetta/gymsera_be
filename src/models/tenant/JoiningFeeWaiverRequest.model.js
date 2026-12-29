const { DataTypes } = require('sequelize');

module.exports = (sequelize) => sequelize.define('JoiningFeeWaiverRequest', {
  id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
  targetType: { type: DataTypes.STRING(16), allowNull: false },
  targetId: { type: DataTypes.UUID, allowNull: false },
  branchId: { type: DataTypes.UUID, allowNull: false },
  status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'PENDING' },
  reason: { type: DataTypes.STRING(500), allowNull: false },
  requestedBy: { type: DataTypes.UUID, allowNull: false },
  requestedAt: { type: DataTypes.DATE, allowNull: false },
  decidedBy: { type: DataTypes.UUID, allowNull: true },
  decidedAt: { type: DataTypes.DATE, allowNull: true },
  decisionNote: { type: DataTypes.STRING(500), allowNull: true },
  joiningFeeAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
  targetSnapshot: { type: DataTypes.JSON, allowNull: false },
  openTargetId: { type: DataTypes.UUID, allowNull: true, unique: 'joining_fee_waiver_open_target_unique' },
}, {
  tableName: 'joining_fee_waiver_requests',
  underscored: true,
  timestamps: true,
  indexes: [{ fields: ['branch_id', 'status', 'requested_at'] }, { fields: ['target_type', 'target_id', 'status'] }],
});
