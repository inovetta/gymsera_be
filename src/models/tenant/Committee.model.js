const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'Committee',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      name: {
        type: DataTypes.STRING(150),
        allowNull: false,
      },
      roundAmount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        field: 'round_amount',
      },
      participants: {
        type: DataTypes.INTEGER.UNSIGNED,
        allowNull: false,
      },
      frequency: {
        type: DataTypes.ENUM('weekly', 'monthly'),
        allowNull: false,
      },
      startDate: {
        type: DataTypes.DATEONLY,
        allowNull: false,
        field: 'start_date',
      },
      dueDay: {
        type: DataTypes.TINYINT.UNSIGNED,
        allowNull: false,
        field: 'due_day',
      },
      payoutTurn: {
        type: DataTypes.INTEGER.UNSIGNED,
        allowNull: false,
        field: 'payout_turn',
      },
      expectedPayoutAmount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        field: 'expected_payout_amount',
      },
      currency: {
        type: DataTypes.STRING(3),
        allowNull: false,
        defaultValue: 'PKR',
      },
      timezone: {
        type: DataTypes.STRING(64),
        allowNull: false,
        defaultValue: 'Asia/Karachi',
      },
      notes: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      status: {
        type: DataTypes.ENUM('active', 'completed', 'archived'),
        allowNull: false,
        defaultValue: 'active',
      },
      payoutReceivedAmount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: true,
        field: 'payout_received_amount',
      },
      payoutReceivedDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
        field: 'payout_received_date',
      },
      payoutNote: {
        type: DataTypes.TEXT,
        allowNull: true,
        field: 'payout_note',
      },
      createdBy: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'created_by',
      },
      archivedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'archived_at',
      },
      archivedBy: {
        type: DataTypes.UUID,
        allowNull: true,
        field: 'archived_by',
      },
    },
    {
      tableName: 'committees',
      underscored: true,
      timestamps: true,
      indexes: [
        { name: 'committees_status_idx', fields: ['status'] },
        { name: 'committees_start_date_idx', fields: ['start_date'] },
      ],
    }
  );
};

