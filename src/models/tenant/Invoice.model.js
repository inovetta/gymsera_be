const { DataTypes } = require('sequelize');
const { InvoiceStatus } = require('../../constants/payment-status');

module.exports = (sequelize) => {
  return sequelize.define(
    'Invoice',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      // Platform user ID (cross-DB reference)
      userId: {
        type: DataTypes.UUID,
        allowNull: false,
      },
      invoiceNo: {
        type: DataTypes.STRING(50),
        allowNull: false,
        unique: true,
      },
      invoiceType: {
        type: DataTypes.ENUM('MEMBERSHIP', 'TRAINER', 'PRODUCT', 'SERVICE'),
        allowNull: false,
        defaultValue: 'MEMBERSHIP',
      },
      referenceEntityId: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      subtotal: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
      },
      discountAmount: {
        type: DataTypes.DECIMAL(10, 2),
        defaultValue: 0.0,
      },
      taxAmount: {
        type: DataTypes.DECIMAL(10, 2),
        defaultValue: 0.0,
      },
      totalAmount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
      },
      dueDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      paidAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      status: {
        type: DataTypes.ENUM(...Object.values(InvoiceStatus)),
        allowNull: false,
        defaultValue: InvoiceStatus.DRAFT,
      },
      // Branch this invoice belongs to
      branchId: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      // Platform user ID who created this invoice
      createdBy: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      // Role of creator ('HOST' | 'ADMIN' | 'STAFF' | 'MEMBER' | 'SYSTEM')
      createdByRole: {
        type: DataTypes.STRING(30),
        allowNull: true,
      },
      // Additive response-only breakdown. Membership discounts currently mean
      // the joining fee was explicitly waived; persisting the amount in the
      // existing discount column keeps totals correct without a schema change.
      lineItems: {
        type: DataTypes.VIRTUAL,
        get() {
          const amount = Number(this.getDataValue('discountAmount') || 0);
          return this.getDataValue('invoiceType') === 'MEMBERSHIP' && amount > 0
            ? [{ type: 'DISCOUNT', label: 'Joining fee waived', amount: amount.toFixed(2) }]
            : [];
        },
      },
    },
    {
      tableName: 'invoices',
      underscored: true,
      timestamps: true,
      indexes: [
        { unique: true, fields: ['invoice_no'] },
        { fields: ['user_id'] },
        { fields: ['status'] },
        { fields: ['due_date'] },
      ],
    }
  );
};
