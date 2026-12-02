const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'CommitteeRound',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      committeeId: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'committee_id',
      },
      roundNumber: {
        type: DataTypes.INTEGER.UNSIGNED,
        allowNull: false,
        field: 'round_number',
      },
      dueDate: {
        type: DataTypes.DATEONLY,
        allowNull: false,
        field: 'due_date',
      },
      amountDue: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        field: 'amount_due',
      },
      amountPaid: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
        defaultValue: '0.00',
        field: 'amount_paid',
      },
      paidDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
        field: 'paid_date',
      },
      note: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      status: {
        type: DataTypes.ENUM('pending', 'partial', 'paid'),
        allowNull: false,
        defaultValue: 'pending',
      },
      dueSoonNotifiedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'due_soon_notified_at',
      },
      dueTodayNotifiedAt: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'due_today_notified_at',
      },
    },
    {
      tableName: 'committee_rounds',
      underscored: true,
      timestamps: true,
      indexes: [
        {
          name: 'committee_rounds_committee_round_unique',
          unique: true,
          fields: ['committee_id', 'round_number'],
        },
        { name: 'committee_rounds_due_date_status_idx', fields: ['due_date', 'status'] },
      ],
    }
  );
};

