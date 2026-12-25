/**
 * Approvable commands for the Expenses module.
 */
const { register } = require('./index');
const { createError } = require('../../utils/response.utils');
const { moneyText } = require('../../utils/currency.utils');

/**
 * expenses.create.
 *
 * The row is only written once the expense is permitted — either because the actor
 * holds `expenses.create.direct`, or because an approver decided it. Nothing is
 * persisted to `expenses` while a request is pending, so reports never count money
 * that has not been agreed.
 */
register({
  actionKey: 'expenses.create',

  summarize: (p) => {
    const amount = p.amount != null ? moneyText(Number(p.amount).toLocaleString('en-US'), p.currency) : '';
    return [p.title || 'Expense', amount].filter(Boolean).join(' — ');
  },

  validate: async (ctx, payload) => {
    if (!payload || !payload.title) throw createError('An expense needs a title', 400);
    if (payload.amount == null || Number(payload.amount) <= 0) {
      throw createError('An expense needs a positive amount', 400);
    }
    if (!ctx.branchId) throw createError('A branch is required to record an expense', 400);

    if (payload.categoryId) {
      const { ExpenseCategory } = ctx.tenantDb.models;
      const category = await ExpenseCategory.findByPk(payload.categoryId);
      if (!category) throw createError('That expense category no longer exists', 409);
    }
  },

  execute: async (ctx, payload) => {
    const { Expense } = ctx.tenantDb.models;
    return Expense.create({
      branchId: ctx.branchId,
      categoryId: payload.categoryId || null,
      title: payload.title,
      amount: payload.amount,
      expenseDate: payload.expenseDate || new Date(),
      paymentMethod: payload.paymentMethod || 'cash',
      vendorName: payload.vendorName || null,
      notes: payload.notes || null,
      receiptUrl: payload.receiptUrl || null,
      isRecurring: Boolean(payload.isRecurring),
      recurrenceFrequency: payload.recurrenceFrequency || null,
      recurrenceEndDate: payload.recurrenceEndDate || null,
      status: 'approved',
      // The requester owns the expense even when someone else approved it.
      createdBy: ctx.requestedBy || ctx.userId,
      reviewedBy: ctx.userId,
    });
  },
});

register({
  actionKey: 'expenses.delete',
  summarize: (payload) => `${payload.operation === 'update' ? 'Update' : 'Delete'} expense ${payload.expenseId}`,
  validate: async (ctx, payload) => {
    if (!payload?.branchId || !payload.expenseId || !['update', 'delete'].includes(payload.operation)) {
      throw createError('An expense, branch and operation are required', 400);
    }
    const expense = await ctx.tenantDb.models.Expense.findOne({ where: { id: payload.expenseId, branchId: payload.branchId } });
    if (!expense) throw createError('Expense not found', 404, 'not_found');
    if (payload.operation === 'update' && (!payload.patch || !Object.keys(payload.patch).length)) {
      throw createError('At least one expense field is required', 422, 'validation_failed');
    }
  },
  execute: async (ctx, payload) => {
    const { Expense } = ctx.tenantDb.models;
    const expense = await Expense.findOne({ where: { id: payload.expenseId, branchId: payload.branchId } });
    if (!expense) throw createError('Expense not found', 404, 'not_found');
    if (payload.operation === 'delete') {
      const templateId = expense.recurringTemplateId || expense.id;
      if (payload.deleteSeries && (expense.isRecurring || expense.recurringTemplateId)) {
        await Expense.destroy({ where: { [require('sequelize').Op.or]: [{ id: templateId }, { recurringTemplateId: templateId }], branchId: payload.branchId } });
      } else await expense.destroy();
      return { message: 'Expense deleted successfully' };
    }
    await expense.update(payload.patch);
    if (payload.updateSeries) {
      const templateId = expense.recurringTemplateId || expense.id;
      const seriesFields = ['categoryId', 'title', 'amount', 'paymentMethod', 'vendorName'];
      const seriesPatch = Object.fromEntries(seriesFields.filter((key) => payload.patch[key] !== undefined).map((key) => [key, payload.patch[key]]));
      await Expense.update(seriesPatch, { where: { [require('sequelize').Op.or]: [{ id: templateId }, { recurringTemplateId: templateId }], branchId: payload.branchId } });
    }
    return expense.reload();
  },
});
