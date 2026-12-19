const reportsService = require('../services/reports.service');
const { sendSuccess } = require('../utils/response.utils');
const { resolveBranchScope } = require('../utils/branchAccess.utils');
const memberGenderScope = require('../services/member-gender-scope.service');

const genderWhereFor = async (req, scope) => memberGenderScope.whereForBranchGenderScopes(
  req.tenantDb,
  await memberGenderScope.resolveBranchGenderScopes(req, scope),
);

// ── GET /reports/dashboard (GYM_HOST / BRANCH_MANAGER) ───────────────────────
const hostDashboard = async (req, res, next) => {
  try {
    const { year, month, packageId, paymentMethod, paymentStatus } = req.query;
    const genderWhere = await genderWhereFor(req, { branchIds: req.permittedBranchIds ?? null });
    const hasFilter = year || month || packageId || paymentMethod || paymentStatus;
    const kpis = hasFilter
      ? await reportsService.hostDashboardFiltered(req.tenantDb, { year, month, packageId, paymentMethod, paymentStatus, branchIds: req.permittedBranchIds, genderWhere })
      : await reportsService.hostDashboard(req.tenantDb, { branchIds: req.permittedBranchIds, genderWhere });
    return sendSuccess(res, kpis);
  } catch (err) {
    next(err);
  }
};

// ── GET /reports/monthly ──────────────────────────────────────────────────────
const monthlyBreakdown = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.query.branchId, 'dashboard.revenue.view', 'revenue');
    const genderWhere = await genderWhereFor(req, scope);
    const data = await reportsService.monthlyBreakdown(req.tenantDb, {
      ...req.query,
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      genderWhere,
    });
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
};

// ── GET /reports/monthly/export-pdf ──────────────────────────────────────────
const monthlyExportPdf = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.query.branchId, 'dashboard.revenue.view', 'revenue');
    const genderWhere = await genderWhereFor(req, scope);
    const data = await reportsService.monthlyBreakdown(req.tenantDb, {
      ...req.query,
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      genderWhere,
    });
    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ margin: 40 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="monthly-report-${data.period.year}-${String(data.period.month).padStart(2, '0')}.pdf"`
    );
    doc.pipe(res);

    doc.fontSize(18).text(
      `Monthly Report — ${data.period.year}/${String(data.period.month).padStart(2, '0')}`,
      { align: 'center' }
    );
    doc.moveDown();

    doc.fontSize(13).text('Revenue by Day', { underline: true });
    doc.moveDown(0.4);
    if (!data.revenueByDay.length) {
      doc.fontSize(11).text('No revenue data.');
    } else {
      data.revenueByDay.forEach((r) => {
        doc.fontSize(11).text(
          `  ${r.day} — PKR ${parseFloat(r.totalRevenue).toLocaleString()} (${r.count} payments)`
        );
      });
    }

    doc.moveDown();
    doc.fontSize(13).text('New Subscriptions by Day', { underline: true });
    doc.moveDown(0.4);
    if (!data.subscriptionsByDay.length) {
      doc.fontSize(11).text('No subscriptions.');
    } else {
      data.subscriptionsByDay.forEach((s) => {
        doc.fontSize(11).text(`  ${s.day} — ${s.count} subscription(s)`);
      });
    }

    doc.moveDown();
    doc.fontSize(13).text('Check-Ins by Day', { underline: true });
    doc.moveDown(0.4);
    if (!data.checkInsByDay.length) {
      doc.fontSize(11).text('No check-ins.');
    } else {
      data.checkInsByDay.forEach((c) => {
        doc.fontSize(11).text(`  ${c.day} — ${c.count} check-in(s)`);
      });
    }

    doc.end();
  } catch (err) {
    next(err);
  }
};

// ── GET /reports/monthly/print-layout ────────────────────────────────────────
const monthlyPrintLayout = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.query.branchId, 'dashboard.revenue.view', 'revenue');
    const genderWhere = await genderWhereFor(req, scope);
    const data = await reportsService.monthlyBreakdown(req.tenantDb, {
      ...req.query,
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      genderWhere,
    });

    const rows = (arr, cols) =>
      arr.map((r) => `<tr>${cols.map((c) => `<td>${r[c] ?? ''}</td>`).join('')}</tr>`).join('');

    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>Monthly Report ${data.period.year}/${data.period.month}</title>
<style>
  body{font-family:Arial,sans-serif;padding:24px}
  h1,h2{color:#1a1a2e}
  table{border-collapse:collapse;width:100%;margin-bottom:24px}
  th,td{border:1px solid #ccc;padding:6px 10px;text-align:left}
  th{background:#f5f5f5}
  @media print{button{display:none}}
</style>
</head><body>
<h1>Monthly Report &mdash; ${data.period.year}/${String(data.period.month).padStart(2, '0')}</h1>
<h2>Revenue by Day</h2>
<table><thead><tr><th>Day</th><th>Total Revenue (PKR)</th><th>Payments</th></tr></thead><tbody>
${rows(data.revenueByDay, ['day', 'totalRevenue', 'count'])}
</tbody></table>
<h2>New Subscriptions by Day</h2>
<table><thead><tr><th>Day</th><th>Subscriptions</th></tr></thead><tbody>
${rows(data.subscriptionsByDay, ['day', 'count'])}
</tbody></table>
<h2>Check-Ins by Day</h2>
<table><thead><tr><th>Day</th><th>Check-Ins</th></tr></thead><tbody>
${rows(data.checkInsByDay, ['day', 'count'])}
</tbody></table>
<button onclick="window.print()">Print</button>
</body></html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } catch (err) {
    next(err);
  }
};

// ── GET /admin/reports/platform (PLATFORM_ADMIN) ──────────────────────────────
const platformSummary = async (req, res, next) => {
  try {
    const summary = await reportsService.platformSummary();
    return sendSuccess(res, summary);
  } catch (err) {
    next(err);
  }
};

const yearlyRevenue = async (req, res, next) => {
  try {
    const genderWhere = await genderWhereFor(req, { branchIds: req.permittedBranchIds ?? null });
    const data = await reportsService.yearlyRevenue(req.tenantDb, req.query.year, { branchIds: req.permittedBranchIds, genderWhere });
    return sendSuccess(res, data);
  } catch (err) { next(err); }
};

const weeklyAttendance = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.query.branchId, 'checkins.view', 'check-ins');
    const genderWhere = await genderWhereFor(req, scope);
    const data = await reportsService.weeklyAttendance(req.tenantDb, { branchId: scope.branchId, branchIds: scope.branchIds, genderWhere });
    return sendSuccess(res, data);
  } catch (err) { next(err); }
};

// ── GET /reports/branch/:branchId ────────────────────────────────────────────
const branchReport = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.params.branchId, 'dashboard.revenue.view', 'revenue');
    const genderWhere = await genderWhereFor(req, scope);
    const data = await reportsService.branchReport(req.tenantDb, scope.branchId, { genderWhere });
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
};

const membershipRevenueByPricing = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.query.branchId, 'dashboard.revenue.view', 'revenue');
    const result = await reportsService.membershipRevenueByPricing(req.tenantDb, {
      ...req.query,
      branchId: scope.branchId,
      branchIds: scope.branchIds,
    });
    const ids = scope.branchId ? [scope.branchId] : scope.branchIds;
    if (!req.user?.isOwner && Array.isArray(ids) && ids.length) {
      const access = require('../services/access.service');
      const branches = await Promise.all(ids.map(async (id) => ({ id, scope: (await access.resolve(req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, id)).genderScope })));
      result.rows = result.rows.filter((row) => branches.some(({ id, scope: genderScope }) => {
        if (id !== req.query.branchId && req.query.branchId && id !== req.query.branchId) return false;
        return genderScope === 'BOTH' || (genderScope === 'FEMALE_ONLY' && ['WOMEN', 'EVERYONE'].includes(row.audience)) || (genderScope === 'MALE_ONLY' && ['MEN', 'EVERYONE'].includes(row.audience));
      }));
    }
    return sendSuccess(res, result);
  } catch (err) { next(err); }
};

const familyReport = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-report.service').report(req, req.query)); }
  catch (err) { return next(err); }
};

const serviceRevenueReport = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.query.branchId, 'services.reports.view', 'service reports');
    if (!scope.branchId) {
      const err = new Error('Select a branch to view service revenue.');
      err.statusCode = 422;
      err.code = 'branch_required';
      throw err;
    }
    const data = await reportsService.serviceRevenueReport(req.tenantDb, { branchId: scope.branchId, from: req.query.from, to: req.query.to, groupBy: req.query.groupBy || 'service' });
    return sendSuccess(res, data);
  } catch (err) { next(err); }
};

module.exports = { hostDashboard, monthlyBreakdown, monthlyExportPdf, monthlyPrintLayout, platformSummary, yearlyRevenue, weeklyAttendance, branchReport, membershipRevenueByPricing, familyReport, serviceRevenueReport };
