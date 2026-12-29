/**
 * Tenant models factory.
 *
 * Called once per tenant connection (by TenantDbManager) with the tenant's
 * Sequelize instance. Registers all tenant-side models and their associations.
 *
 * Returns an object with all models so controllers can destructure what they need:
 *   const { Gym, Branch, MembershipPlan } = req.tenantDb.models;
 */
const registerTenantModels = (sequelize) => {
  const Gym = require('./Gym.model')(sequelize);
  const Branch = require('./Branch.model')(sequelize);
  const GymStaff = require('./GymStaff.model')(sequelize);
  const MemberProfile = require('./MemberProfile.model')(sequelize);
  const MembershipPlan = require('./MembershipPlan.model')(sequelize);
  const MemberSubscription = require('./MemberSubscription.model')(sequelize);
  const AttendanceLog = require('./AttendanceLog.model')(sequelize);
  const Payment = require('./Payment.model')(sequelize);
  const Invoice = require('./Invoice.model')(sequelize);
  const Trainer = require('./Trainer.model')(sequelize);
  const Announcement = require('./Announcement.model')(sequelize);
  const ClassSchedule = require('./ClassSchedule.model')(sequelize);
  const BranchVisibilityHistory = require('./BranchVisibilityHistory.model')(sequelize);
  const StaffActionRequest = require('./StaffActionRequest.model')(sequelize);
  const ExpenseCategory = require('./ExpenseCategory.model')(sequelize);
  const Expense = require('./Expense.model')(sequelize);

  // ── Access control (see src/constants/permissions.js) ────────────────────────
  const RoleAssignment = require('./RoleAssignment.model')(sequelize);
  const RoleAssignmentBranch = require('./RoleAssignmentBranch.model')(sequelize);
  const AssignmentOverride = require('./AssignmentOverride.model')(sequelize);
  const ApprovalRequest = require('./ApprovalRequest.model')(sequelize);
  const ApprovalPolicy = require('./ApprovalPolicy.model')(sequelize);
  const AuditLog = require('./AuditLog.model')(sequelize);

  // ── Collection ledger (see src/services/ledger.service.js) ───────────────────
  const LedgerDay = require('./LedgerDay.model')(sequelize);
  const LedgerAdjustment = require('./LedgerAdjustment.model')(sequelize);

  // ── Capacity Outbox (see spec §6.2, CAP-02) ──────────────────────────────────
  const CapacityOutbox = require('./CapacityOutbox.model')(sequelize);

  // ── Idempotency (see spec §11.2, REL-01) ─────────────────────────────────────
  const IdempotencyRecord = require('./IdempotencyRecord.model')(sequelize);

  // ── Payouts (see spec §6.3, PAY-10) ──────────────────────────────────────────
  const Payout = require('./Payout.model')(sequelize);

  // ── Invoice Sequences (see spec §12.4, PAY-05) ──────────────────────────────
  const InvoiceSequence = require('./InvoiceSequence.model')(sequelize);
  // NEW-253: members' refund requests (tenant migration 028).
  const RefundRequest = require('./RefundRequest.model')(sequelize);
  const JoiningFeeWaiverRequest = require('./JoiningFeeWaiverRequest.model')(sequelize);
  const MembershipFreeze = require('./MembershipFreeze.model')(sequelize);
  const MembershipReminder = require('./MembershipReminder.model')(sequelize);
  const MembershipPricingOption = require('./MembershipPricingOption.model')(sequelize);
  const MembershipPricingDiscountRule = require('./MembershipPricingDiscountRule.model')(sequelize);
  const MembershipPriceQuote = require('./MembershipPriceQuote.model')(sequelize);
  const MembershipPricingSnapshot = require('./MembershipPricingSnapshot.model')(sequelize);
  const InvoiceLine = require('./InvoiceLine.model')(sequelize);
  const ReferralProgramme = require('./ReferralProgramme.model')(sequelize);
  const ReferralPartner = require('./ReferralPartner.model')(sequelize);
  const ReferralInvitation = require('./ReferralInvitation.model')(sequelize);
  const ReferralEvent = require('./ReferralEvent.model')(sequelize);
  const FamilyMembershipPlan = require('./FamilyMembershipPlan.model')(sequelize);
  const FamilySubscription = require('./FamilySubscription.model')(sequelize);
  const FamilyMember = require('./FamilyMember.model')(sequelize);
  const FamilyInvitation = require('./FamilyInvitation.model')(sequelize);
  const FamilyMemberConsent = require('./FamilyMemberConsent.model')(sequelize);
  const FamilyRosterEvent = require('./FamilyRosterEvent.model')(sequelize);
  const ServicePriceQuote = require('./ServicePriceQuote.model')(sequelize);
  const ServicePurchase = require('./ServicePurchase.model')(sequelize);
  const AdditionalService = require('./AdditionalService.model')(sequelize);
  const AdditionalServiceOption = require('./AdditionalServiceOption.model')(sequelize);
  const ServicePurchaseEvent = require('./ServicePurchaseEvent.model')(sequelize);

  // ── My Committee (personal tracker, tenant migration 033) ────────────────────
  const Committee = require('./Committee.model')(sequelize);
  const CommitteeRound = require('./CommitteeRound.model')(sequelize);
  const CommitteePayment = require('./CommitteePayment.model')(sequelize);
  const PaymentProviderEvent = require('./PaymentProviderEvent.model')(sequelize);

  // ── Associations ─────────────────────────────────────────────────────────────

  FamilyMembershipPlan.hasMany(FamilySubscription, { foreignKey: 'familyPlanId', as: 'familySubscriptions', constraints: false });
  FamilySubscription.belongsTo(FamilyMembershipPlan, { foreignKey: 'familyPlanId', as: 'familyPlan', constraints: false });
  FamilySubscription.hasMany(FamilyMember, { foreignKey: 'familySubscriptionId', as: 'members', constraints: false });
  FamilyMember.belongsTo(FamilySubscription, { foreignKey: 'familySubscriptionId', as: 'family', constraints: false });
  MemberSubscription.hasMany(FamilyMember, { foreignKey: 'memberSubscriptionId', as: 'familyMemberLinks', constraints: false });
  FamilyMember.belongsTo(MemberSubscription, { foreignKey: 'memberSubscriptionId', as: 'subscription', constraints: false });
  FamilySubscription.hasMany(FamilyInvitation, { foreignKey: 'familySubscriptionId', as: 'invitations', constraints: false });
  FamilyInvitation.belongsTo(FamilySubscription, { foreignKey: 'familySubscriptionId', as: 'family', constraints: false });
  FamilySubscription.hasMany(FamilyMemberConsent, { foreignKey: 'familySubscriptionId', as: 'memberConsents', constraints: false });
  FamilyMemberConsent.belongsTo(FamilySubscription, { foreignKey: 'familySubscriptionId', as: 'family', constraints: false });
  FamilySubscription.hasMany(FamilyRosterEvent, { foreignKey: 'familySubscriptionId', as: 'rosterEvents', constraints: false });
  FamilyRosterEvent.belongsTo(FamilySubscription, { foreignKey: 'familySubscriptionId', as: 'family', constraints: false });

  // Branch ↔ Payout
  Branch.hasMany(Payout, { foreignKey: 'branchId', as: 'payouts' });
  Payout.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // Gym ↔ Branch
  Gym.hasMany(Branch, { foreignKey: 'businessId', as: 'branches', onDelete: 'CASCADE' });
  Branch.belongsTo(Gym, { foreignKey: 'businessId', as: 'gym' });

  // Branch ↔ BranchVisibilityHistory
  Branch.hasMany(BranchVisibilityHistory, { foreignKey: 'branchId', as: 'visibilityHistory', onDelete: 'CASCADE' });
  BranchVisibilityHistory.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // Branch ↔ GymStaff
  Branch.hasMany(GymStaff, { foreignKey: 'branchId', as: 'staff' });
  GymStaff.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // Gym ↔ MembershipPlan (gym-wide plans)
  Gym.hasMany(MembershipPlan, { foreignKey: 'businessId', as: 'membershipPlans' });
  MembershipPlan.belongsTo(Gym, { foreignKey: 'businessId', as: 'gym' });

  // Branch ↔ MembershipPlan (branch-specific plans)
  Branch.hasMany(MembershipPlan, { foreignKey: 'branchId', as: 'branchPlans' });
  MembershipPlan.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // Branch ↔ MemberSubscription
  Branch.hasMany(MemberSubscription, { foreignKey: 'branchId', as: 'subscriptions' });
  MemberSubscription.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // MembershipPlan ↔ MemberSubscription
  MembershipPlan.hasMany(MemberSubscription, { foreignKey: 'membershipPlanId', as: 'subscriptions' });
  MemberSubscription.belongsTo(MembershipPlan, { foreignKey: 'membershipPlanId', as: 'plan' });
  MemberSubscription.belongsTo(MembershipPlan, { foreignKey: 'pendingPlanId', as: 'pendingPlan' });
  // One immutable pricing snapshot is written for each option-priced payment.
  // Joining it to the existing payment read keeps staff subscription lists
  // within their established query budget.
  Payment.hasOne(MembershipPricingSnapshot, { foreignKey: 'paymentId', as: 'membershipPricingSnapshot', constraints: false });
  MembershipPricingSnapshot.belongsTo(Payment, { foreignKey: 'paymentId', as: 'payment', constraints: false });
  MemberSubscription.hasMany(MembershipFreeze, { foreignKey: 'subscriptionId', as: 'freezeRequests', onDelete: 'CASCADE' });
  MembershipFreeze.belongsTo(MemberSubscription, { foreignKey: 'subscriptionId', as: 'subscription' });
  MemberSubscription.hasOne(MembershipReminder, { foreignKey: 'subscriptionId', as: 'expiryReminder', onDelete: 'CASCADE' });
  MembershipReminder.belongsTo(MemberSubscription, { foreignKey: 'subscriptionId', as: 'subscription' });

  // MemberSubscription ↔ AttendanceLog
  MemberSubscription.hasMany(AttendanceLog, { foreignKey: 'memberSubscriptionId', as: 'attendanceLogs' });
  AttendanceLog.belongsTo(MemberSubscription, { foreignKey: 'memberSubscriptionId', as: 'subscription' });

  // Branch ↔ AttendanceLog
  Branch.hasMany(AttendanceLog, { foreignKey: 'branchId', as: 'attendanceLogs' });
  AttendanceLog.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // Branch ↔ Trainer
  Branch.hasMany(Trainer, { foreignKey: 'branchId', as: 'trainers' });
  Trainer.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // Branch ↔ Announcement
  Branch.hasMany(Announcement, { foreignKey: 'branchId', as: 'announcements', onDelete: 'CASCADE' });
  Announcement.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // Branch ↔ ClassSchedule
  Branch.hasMany(ClassSchedule, { foreignKey: 'branchId', as: 'classSchedules', onDelete: 'CASCADE' });
  ClassSchedule.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // GymStaff ↔ StaffActionRequest
  GymStaff.hasMany(StaffActionRequest, { foreignKey: 'staffId', as: 'actionRequests', onDelete: 'CASCADE' });
  StaffActionRequest.belongsTo(GymStaff, { foreignKey: 'staffId', as: 'staff' });

  // Branch ↔ Expense
  Branch.hasMany(Expense, { foreignKey: 'branchId', as: 'expenses', onDelete: 'CASCADE' });
  Expense.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // ExpenseCategory ↔ Expense
  ExpenseCategory.hasMany(Expense, { foreignKey: 'categoryId', as: 'expenses' });
  Expense.belongsTo(ExpenseCategory, { foreignKey: 'categoryId', as: 'category' });

  // RoleAssignment ↔ RoleAssignmentBranch
  RoleAssignment.hasMany(RoleAssignmentBranch, { foreignKey: 'assignmentId', as: 'branchLinks', onDelete: 'CASCADE' });
  RoleAssignmentBranch.belongsTo(RoleAssignment, { foreignKey: 'assignmentId', as: 'assignment' });

  // RoleAssignmentBranch ↔ Branch (no constraint: assignments outlive branch archival)
  RoleAssignmentBranch.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch', constraints: false });

  // RoleAssignment ↔ AssignmentOverride
  RoleAssignment.hasMany(AssignmentOverride, { foreignKey: 'assignmentId', as: 'overrides', onDelete: 'CASCADE' });
  AssignmentOverride.belongsTo(RoleAssignment, { foreignKey: 'assignmentId', as: 'assignment' });

  // ApprovalRequest ↔ Branch
  ApprovalRequest.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch', constraints: false });

  // LedgerDay ↔ Branch
  Branch.hasMany(LedgerDay, { foreignKey: 'branchId', as: 'ledgerDays' });
  LedgerDay.belongsTo(Branch, { foreignKey: 'branchId', as: 'branch' });

  // LedgerDay ↔ LedgerAdjustment
  LedgerDay.hasMany(LedgerAdjustment, { foreignKey: 'ledgerDayId', as: 'adjustments' });
  LedgerAdjustment.belongsTo(LedgerDay, { foreignKey: 'ledgerDayId', as: 'ledgerDay' });

  // Expense ↔ Expense (Self-referencing for recurring templates)
  Expense.hasMany(Expense, { foreignKey: 'recurringTemplateId', as: 'generatedInstances' });
  Expense.belongsTo(Expense, { foreignKey: 'recurringTemplateId', as: 'template' });

  // Committee ↔ CommitteeRound ↔ CommitteePayment
  Committee.hasMany(CommitteeRound, { foreignKey: 'committeeId', as: 'rounds', onDelete: 'CASCADE' });
  CommitteeRound.belongsTo(Committee, { foreignKey: 'committeeId', as: 'committee' });
  Committee.hasMany(CommitteePayment, { foreignKey: 'committeeId', as: 'payments', onDelete: 'CASCADE' });
  CommitteePayment.belongsTo(Committee, { foreignKey: 'committeeId', as: 'committee' });
  CommitteeRound.hasMany(CommitteePayment, { foreignKey: 'roundId', as: 'payments', onDelete: 'CASCADE' });
  CommitteePayment.belongsTo(CommitteeRound, { foreignKey: 'roundId', as: 'round' });

  // Discovery snapshot (PERF-06): any write to what the public listing is built
  // from drops the cached snapshot immediately.
  require('../../services/discovery-cache.service').watchModels([Gym, Branch, MembershipPlan]);

  // ZKTeco devices (docs/ZKTECO_PUSH_DEVICE_SYNC.md §8.2): a membership, member or staff change
  // queues a device reconcile through the outbox. Nothing is written for a tenant without devices.
  require('../../services/devices/device-triggers').attachHooks({ MemberSubscription, MemberProfile, GymStaff });

  return {
    Gym,
    Branch,
    GymStaff,
    MemberProfile,
    MembershipPlan,
    MemberSubscription,
    AttendanceLog,
    Payment,
    Invoice,
    Trainer,
    Announcement,
    ClassSchedule,
    BranchVisibilityHistory,
    StaffActionRequest,
    ExpenseCategory,
    Expense,
    RoleAssignment,
    RoleAssignmentBranch,
    AssignmentOverride,
    ApprovalRequest,
    ApprovalPolicy,
    AuditLog,
    LedgerDay,
    LedgerAdjustment,
    CapacityOutbox,
    Outbox: CapacityOutbox,
    IdempotencyRecord,
    Payout,
    InvoiceSequence,
    RefundRequest,
    JoiningFeeWaiverRequest,
    MembershipFreeze,
    MembershipReminder,
    MembershipPricingOption,
    MembershipPricingDiscountRule,
    MembershipPriceQuote,
    MembershipPricingSnapshot,
    InvoiceLine,
    ReferralProgramme,
    ReferralPartner,
    ReferralInvitation,
    ReferralEvent,
    FamilyMembershipPlan,
    FamilySubscription,
    FamilyMember,
    FamilyInvitation,
    FamilyMemberConsent,
    FamilyRosterEvent,
    ServicePriceQuote,
    ServicePurchase,
    AdditionalService,
    AdditionalServiceOption,
    ServicePurchaseEvent,
    Committee,
    CommitteeRound,
    CommitteePayment,
    PaymentProviderEvent,
  };
};

module.exports = registerTenantModels;
