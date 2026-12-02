const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  return sequelize.define(
    'CommitteePayment',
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
      roundId: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'round_id',
      },
      amount: {
        type: DataTypes.DECIMAL(12, 2),
        allowNull: false,
      },
      paidDate: {
        type: DataTypes.DATEONLY,
        allowNull: false,
        field: 'paid_date',
      },
      note: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      createdBy: {
        type: DataTypes.UUID,
        allowNull: false,
        field: 'created_by',
      },
      updatedBy: {
        type: DataTypes.UUID,
        allowNull: true,
        field: 'updated_by',
      },
    },
    {
      tableName: 'committee_payments',
      underscored: true,
      timestamps: true,
      indexes: [
        { name: 'committee_payments_committee_id_idx', fields: ['committee_id'] },
        { name: 'committee_payments_round_id_idx', fields: ['round_id'] },
        { name: 'committee_payments_paid_date_idx', fields: ['paid_date'] },
      ],
    }
  );
};

