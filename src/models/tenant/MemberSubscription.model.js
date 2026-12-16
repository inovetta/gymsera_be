const { DataTypes } = require('sequelize');
const { SubscriptionStatus } = require('../../constants/subscription-status');

module.exports = (sequelize) => {
  const MemberSubscription = sequelize.define(
    'MemberSubscription',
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
      branchId: {
        type: DataTypes.UUID,
        allowNull: false,
      },
      membershipPlanId: {
        type: DataTypes.UUID,
        allowNull: false,
      },
      pricingOptionId: { field: 'pricing_option_id', type: DataTypes.UUID, allowNull: true },
      membershipType: { field: 'membership_type', type: DataTypes.ENUM('INDIVIDUAL', 'FAMILY'), allowNull: true },
      pendingPricingOptionId: { field: 'pending_pricing_option_id', type: DataTypes.UUID, allowNull: true },
      startDate: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      endDate: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      status: {
        type: DataTypes.ENUM(...Object.values(SubscriptionStatus)),
        allowNull: false,
        defaultValue: SubscriptionStatus.PENDING,
      },
      autoRenew: {
        type: DataTypes.BOOLEAN,
        defaultValue: false,
      },
      qrCode: {
        type: DataTypes.STRING(500),
        allowNull: true,
        unique: true,
      },
      subscribedAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
      },
      cancelledAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      expiryWarningEndDate: { field: 'expiry_warning_end_date', type: DataTypes.DATEONLY, allowNull: true },
      freezeFrom: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      freezeTo: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      // null = unlimited
      remainingVisits: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      sourceChannel: {
        type: DataTypes.ENUM('ONLINE', 'WALK_IN', 'STAFF'),
        allowNull: true,
        defaultValue: 'WALK_IN',
      },
      notes: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      pendingPlanId: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      pendingChangeEffectiveDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      // Platform user ID who created/initiated this subscription
      createdBy: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      // Role of creator ('HOST' | 'ADMIN' | 'STAFF' | 'MEMBER' | 'SYSTEM')
      createdByRole: {
        type: DataTypes.STRING(30),
        allowNull: true,
      },
      activatedAt: { type: DataTypes.DATE, allowNull: true },
      newMemberRequest: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      // Gym-managed member classification. Deliberately separate from the
      // platform user's personal profile gender.
      gymGender: {
        type: DataTypes.ENUM('MALE', 'FEMALE'),
        allowNull: true,
      },
    },
    {
      tableName: 'member_subscriptions',
      underscored: true,
      timestamps: true,
      indexes: [
        { fields: ['user_id', 'status'] },
        { fields: ['branch_id'] },
        { fields: ['membership_plan_id'] },
        { fields: ['end_date'] },
        { fields: ['status'] },
      ],
      hooks: {
        // The column is immutable once written. Any path that changes a
        // subscription to ACTIVE is an activation, including legacy callers
        // that do not go through payment.service.
        beforeCreate: (subscription) => {
          if ([SubscriptionStatus.ACTIVE, SubscriptionStatus.FROZEN, SubscriptionStatus.EXPIRED].includes(subscription.status) && !subscription.activatedAt) subscription.activatedAt = new Date();
        },
        beforeUpdate: (subscription, options) => {
          if (subscription.changed('endDate') || options.fields?.some((field) => field === 'endDate' || field === 'end_date')) {
            subscription._lifecycleEndDateChanged = true;
          }
          if ([SubscriptionStatus.ACTIVE, SubscriptionStatus.FROZEN, SubscriptionStatus.EXPIRED].includes(subscription.status) && !subscription.activatedAt) subscription.activatedAt = new Date();
        },
        afterUpdate: (subscription, options) => {
          if (!subscription._lifecycleEndDateChanged) return;
          delete subscription._lifecycleEndDateChanged;
          const refresh = () => require('../../services/membership-lifecycle.service')
            .refreshReminderForEndDateChange(subscription).catch((err) => console.warn('[Subscription] reminder reschedule failed:', err.message));
          if (options.transaction) options.transaction.afterCommit(refresh);
          else return refresh();
        },
      },
    }
  );

  // Bulk status transitions do not invoke beforeUpdate. Preserve the same
  // first-activation invariant for legacy callers that use Model.update().
  MemberSubscription.addHook('beforeBulkUpdate', async (options) => {
    options.lifecycleEndDateChanged = Object.prototype.hasOwnProperty.call(options.attributes || {}, 'endDate');
    const nextStatus = options.attributes?.status;
    if (![SubscriptionStatus.ACTIVE, SubscriptionStatus.FROZEN, SubscriptionStatus.EXPIRED].includes(nextStatus)) return;
    await MemberSubscription.update(
      { activatedAt: new Date() },
      {
        where: { ...(options.where || {}), activatedAt: null },
        transaction: options.transaction,
        hooks: false,
      }
    );
  });
  MemberSubscription.addHook('afterBulkUpdate', async (options) => {
    if (!options.lifecycleEndDateChanged) return;
    const refreshAll = async () => {
      const rows = await MemberSubscription.findAll({ where: options.where || {} });
      await Promise.all(rows.map((row) => require('../../services/membership-lifecycle.service').refreshReminderForEndDateChange(row)));
    };
    if (options.transaction) options.transaction.afterCommit(refreshAll);
    else await refreshAll();
  });

  return MemberSubscription;
};
