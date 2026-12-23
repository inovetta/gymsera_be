const nodemailer = require('nodemailer');
const smtpConfig = require('../config/smtp.config');

let _transporter = null;

const getTransporter = () => {
  if (_transporter) return _transporter;

  _transporter = nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    auth: smtpConfig.auth.user ? smtpConfig.auth : undefined,
    tls: smtpConfig.tls,
  });

  return _transporter;
};

/**
 * The one place a message actually leaves for the SMTP server, grouped so a
 * test can substitute it (tests/harness/mail-fake.js) — the same pattern as
 * billing's appleApi / playApi / stripeApi.
 */
const mailTransport = {
  send: (message) => getTransporter().sendMail(message),
};

/**
 * Send an email using Nodemailer.
 */
const sendMail = async ({ to, subject, html, text }) => {
  const hasSmtp = !!smtpConfig.auth.user;

  if (!hasSmtp) {
    console.warn(`[Email] No SMTP credentials configured. Skipping send to ${to}`);
    return;
  }

  try {
    const info = await mailTransport.send({ from: smtpConfig.from, to, subject, html, text });
    console.log(`[Email] Successfully sent email to ${to} (Subject: "${subject}") — MessageId: ${info.messageId}`);
    return info;
  } catch (err) {
    console.error(`[Email Error] Failed to send email to ${to}:`, err.message);
    throw err;
  }
};

// ── Email templates ───────────────────────────────────────────────────────────

const sendOtpEmail = async (to, fullName, code) => {
  await sendMail({
    to,
    subject: 'GymsEra — Email Verification Code',
    text: `Hi ${fullName},\n\nYour GymsEra verification code is: ${code}\n\nThis code expires in 10 minutes.\n\nIf you did not request this, please ignore this email.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">Email Verification</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Your GymsEra verification code is:</p>
        <div style="font-size:36px;font-weight:bold;letter-spacing:8px;color:#e94560;
                    background:#f5f5f5;border-radius:8px;padding:16px;text-align:center;
                    margin:24px 0">${code}</div>
        <p style="color:#666">This code expires in <strong>10 minutes</strong>.</p>
        <p style="color:#999;font-size:12px">If you did not create a GymsEra account, please ignore this email.</p>
      </div>`,
  });
};

const sendPasswordResetEmail = async (to, fullName, code) => {
  await sendMail({
    to,
    subject: 'GymsEra — Password Reset Code',
    text: `Hi ${fullName},\n\nYour password reset code is: ${code}\n\nThis code expires in 10 minutes.\n\nIf you did not request this, please ignore this email.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">Password Reset</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Your GymsEra password reset code is:</p>
        <div style="font-size:36px;font-weight:bold;letter-spacing:8px;color:#e94560;
                    background:#f5f5f5;border-radius:8px;padding:16px;text-align:center;
                    margin:24px 0">${code}</div>
        <p style="color:#666">This code expires in <strong>10 minutes</strong>.</p>
        <p style="color:#999;font-size:12px">If you did not request this, please ignore this email and ensure your account is safe.</p>
      </div>`,
  });
};

const sendReferralInvitationEmail = async (to, invitationId) => {
  if (!smtpConfig.auth.user) return false;
  const webUrl = (process.env.APP_URL || process.env.FRONTEND_URL || 'https://gymsera.com').replace(/\/+$/, '');
  const url = `${webUrl}/referrals/${encodeURIComponent(invitationId)}`;
  try {
    await mailTransport.send({
      from: smtpConfig.from,
      to,
      subject: 'A gym member invited you to GymsEra',
      text: `A gym member sent you a referral invitation. Open this link after verifying your email: ${url}`,
      html: `<p>A gym member sent you a referral invitation.</p><p><a href="${url}">View referral invitation</a></p><p>Verify this email address before using the referral.</p>`,
    });
    return true;
  } catch (err) {
    console.warn('[Email] Referral invitation was not sent:', err.message);
    return false;
  }
};

const sendTenantApprovedEmail = async (to, fullName, gymName) => {
  await sendMail({
    to,
    subject: 'GymsEra — Your Gym Has Been Approved!',
    text: `Hi ${fullName},\n\nCongratulations! "${gymName}" has been approved on GymsEra. You can now log in and set up your gym profile.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">🎉 Gym Approved!</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Congratulations! <strong>${gymName}</strong> has been approved on GymsEra.</p>
        <p>You can now log in to your host dashboard and start setting up your gym profile, branches, and membership plans.</p>
      </div>`,
  });
};

const sendTenantRejectedEmail = async (to, fullName, gymName, reason) => {
  await sendMail({
    to,
    subject: 'GymsEra — Application Update',
    text: `Hi ${fullName},\n\nUnfortunately, "${gymName}" was not approved at this time.\n\nReason: ${reason}\n\nYou may reapply after addressing the above.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">Application Update</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Unfortunately, <strong>${gymName}</strong> was not approved at this time.</p>
        <p><strong>Reason:</strong> ${reason}</p>
        <p>Please address the above and contact our support team to reapply.</p>
      </div>`,
  });
};

const sendSubscriptionActivatedEmail = async (to, fullName, gymName, planName, endDate) => {
  await sendMail({
    to,
    subject: `GymsEra — Subscription Activated at ${gymName}`,
    text: `Hi ${fullName},\n\nYour ${planName} membership at ${gymName} is now active until ${endDate}. Welcome to the gym!`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">Subscription Activated!</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Your <strong>${planName}</strong> membership at <strong>${gymName}</strong> is now active.</p>
        <p>Valid until: <strong>${endDate}</strong></p>
        <p>Show your QR code at the reception for check-in.</p>
      </div>`,
  });
};

const sendSubscriptionRenewedEmail = async (to, fullName, gymName, planName, endDate) => {
  await sendMail({
    to,
    subject: `GymsEra — Subscription Renewed at ${gymName}`,
    text: `Hi ${fullName},\n\nYour ${planName} membership at ${gymName} has been renewed and is valid until ${endDate}.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">Subscription Renewed</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Your <strong>${planName}</strong> at <strong>${gymName}</strong> has been renewed.</p>
        <p>New expiry: <strong>${endDate}</strong></p>
      </div>`,
  });
};

const sendSubscriptionExpiringSoonEmail = async (to, fullName, gymName, endDate) => {
  await sendMail({
    to,
    subject: `GymsEra — Your membership at ${gymName} expires soon`,
    text: `Hi ${fullName},\n\nYour membership at ${gymName} expires on ${endDate}. Renew now to keep your access.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#e94560">Membership Expiring Soon</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Your membership at <strong>${gymName}</strong> expires on <strong>${endDate}</strong>.</p>
        <p>Renew now to keep uninterrupted gym access.</p>
      </div>`,
  });
};

const sendSubscriptionExpiredEmail = async (to, fullName, gymName) => {
  await sendMail({
    to,
    subject: `GymsEra — Membership Expired at ${gymName}`,
    text: `Hi ${fullName},\n\nYour membership at ${gymName} has expired. Visit the gym or app to renew.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#e94560">Membership Expired</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Your membership at <strong>${gymName}</strong> has expired.</p>
        <p>Renew your membership to regain access.</p>
      </div>`,
  });
};

const sendPaymentFailedEmail = async (to, fullName, gymName, amount, currency) => {
  await sendMail({
    to,
    subject: 'GymsEra — Payment Failed',
    text: `Hi ${fullName},\n\nYour payment of ${currency} ${amount} for ${gymName} could not be processed. Please update your payment method.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px">
        <h2 style="color:#e94560">Payment Failed</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>Your payment of <strong>${currency} ${amount}</strong> for <strong>${gymName}</strong> could not be processed.</p>
        <p>Please update your payment method to avoid service interruption.</p>
      </div>`,
  });
};

// ── Platform invoice emails ────────────────────────────────────────────────────

const _invoiceBase = ({ invoiceNo, organizationName, description, totalAmount, dueDate, paidAt, bodyHtml, headerColor, headerLabel }) => `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f6f9;font-family:'Helvetica Neue',Arial,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f9;padding:40px 0">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08)">
        <!-- Header -->
        <tr><td style="background:${headerColor};padding:32px 40px">
          <table width="100%"><tr>
            <td><span style="color:#fff;font-size:24px;font-weight:700;letter-spacing:-0.5px">GymsEra</span><br>
              <span style="color:rgba(255,255,255,0.8);font-size:13px">Platform Management</span></td>
            <td align="right"><span style="background:rgba(255,255,255,0.2);color:#fff;font-size:12px;font-weight:600;padding:6px 14px;border-radius:20px">${headerLabel}</span></td>
          </tr></table>
        </td></tr>
        <!-- Invoice details -->
        <tr><td style="padding:32px 40px">
          ${bodyHtml}
          <!-- Invoice summary box -->
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#f8fafc;border-radius:8px;padding:24px;margin:24px 0">
            <tr>
              <td style="font-size:13px;color:#64748b">Invoice No.</td>
              <td align="right" style="font-size:13px;font-weight:600;color:#1e293b">${invoiceNo}</td>
            </tr>
            <tr><td colspan="2" style="border-top:1px solid #e2e8f0;padding-top:12px;margin-top:12px"></td></tr>
            ${description ? `<tr><td style="font-size:13px;color:#64748b;padding-top:8px">Description</td><td align="right" style="font-size:13px;color:#1e293b;padding-top:8px">${description}</td></tr>` : ''}
            ${dueDate ? `<tr><td style="font-size:13px;color:#64748b;padding-top:8px">Due Date</td><td align="right" style="font-size:13px;color:#1e293b;padding-top:8px">${dueDate}</td></tr>` : ''}
            ${paidAt ? `<tr><td style="font-size:13px;color:#64748b;padding-top:8px">Paid On</td><td align="right" style="font-size:13px;color:#16a34a;font-weight:600;padding-top:8px">${new Date(paidAt).toLocaleDateString('en-US', { year:'numeric',month:'long',day:'numeric' })}</td></tr>` : ''}
            <tr><td colspan="2" style="border-top:1px solid #e2e8f0;padding-top:12px;margin-top:12px"></td></tr>
            <tr>
              <td style="font-size:15px;font-weight:700;color:#1e293b">Total Amount</td>
              <td align="right" style="font-size:18px;font-weight:700;color:${headerColor}">PKR ${Number(totalAmount).toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>
            </tr>
          </table>
        </td></tr>
        <!-- Footer -->
        <tr><td style="background:#f8fafc;padding:24px 40px;border-top:1px solid #e2e8f0">
          <p style="font-size:12px;color:#94a3b8;margin:0;text-align:center">
            This is an automated email from GymsEra Platform. Please do not reply directly to this email.<br>
            For support, contact us at <a href="mailto:support@gymsera.com" style="color:#6366f1">support@gymsera.com</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

const sendPlatformInvoiceReminderEmail = async (to, fullName, { invoiceNo, description, totalAmount, dueDate, organizationName }) => {
  const body = `
    <p style="font-size:15px;color:#334155;margin:0 0 8px">Hi <strong>${fullName}</strong>,</p>
    <p style="font-size:15px;color:#334155;margin:0 0 20px">
      This is a friendly reminder that you have an outstanding invoice for your GymsEra platform subscription for
      <strong>${organizationName}</strong>. Please arrange payment before the due date to avoid any service interruption.
    </p>
    <div style="background:#fef3c7;border-left:4px solid #f59e0b;border-radius:4px;padding:14px 18px;margin-bottom:24px">
      <p style="margin:0;font-size:13px;color:#92400e;font-weight:600">⚠️ Payment Due</p>
      <p style="margin:4px 0 0;font-size:13px;color:#78350f">Please settle this invoice by <strong>${dueDate || 'as soon as possible'}</strong> to avoid service disruption.</p>
    </div>`;

  await sendMail({
    to,
    subject: `GymsEra — Invoice ${invoiceNo} Payment Reminder`,
    text: `Hi ${fullName},\n\nThis is a reminder that invoice ${invoiceNo} for ${organizationName} amounting to PKR ${totalAmount} is due on ${dueDate || 'soon'}. Please arrange payment to avoid service interruption.`,
    html: _invoiceBase({ invoiceNo, organizationName, description, totalAmount, dueDate, paidAt: null, bodyHtml: body, headerColor: '#f59e0b', headerLabel: 'Payment Due' }),
  });
};

const sendPlatformInvoicePaidEmail = async (to, fullName, { invoiceNo, description, totalAmount, paidAt, organizationName }) => {
  const body = `
    <p style="font-size:15px;color:#334155;margin:0 0 8px">Hi <strong>${fullName}</strong>,</p>
    <p style="font-size:15px;color:#334155;margin:0 0 20px">
      We have received your payment for your GymsEra platform subscription for <strong>${organizationName}</strong>.
      Thank you for your prompt payment — your subscription remains fully active.
    </p>
    <div style="background:#dcfce7;border-left:4px solid #16a34a;border-radius:4px;padding:14px 18px;margin-bottom:24px">
      <p style="margin:0;font-size:13px;color:#14532d;font-weight:600">✓ Payment Confirmed</p>
      <p style="margin:4px 0 0;font-size:13px;color:#166534">Your invoice has been marked as paid. This receipt confirms full settlement.</p>
    </div>`;

  await sendMail({
    to,
    subject: `GymsEra — Invoice ${invoiceNo} Payment Confirmed`,
    text: `Hi ${fullName},\n\nWe have received your payment for invoice ${invoiceNo} for ${organizationName}. Amount: PKR ${totalAmount}. Thank you!`,
    html: _invoiceBase({ invoiceNo, organizationName, description, totalAmount, dueDate: null, paidAt, bodyHtml: body, headerColor: '#16a34a', headerLabel: 'Payment Confirmed' }),
  });
};

// ── Tenant subscription warning (2 days before platform subscription expires) ─
const sendTenantSubscriptionWarningEmail = async (to, fullName, { organizationName, packageName, endDate }) => {
  const formattedEnd = endDate ? new Date(endDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '—';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08);">
<tr><td style="background:#f59e0b;padding:36px 40px;text-align:center;">
<h1 style="color:#ffffff;margin:0;font-size:22px;font-weight:700;">⚠️ Subscription Expiring Soon</h1>
<p style="color:#fef3c7;margin:8px 0 0;font-size:14px;">Action required to keep your account active</p>
</td></tr>
<tr><td style="padding:36px 40px;">
<p style="color:#374151;font-size:15px;margin:0 0 20px;">Hi <strong>${fullName}</strong>,</p>
<p style="color:#374151;font-size:15px;line-height:1.6;margin:0 0 24px;">Your <strong>${packageName}</strong> platform subscription for <strong>${organizationName}</strong> is expiring on <strong>${formattedEnd}</strong> — that's in 2 days.</p>
<div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:20px;margin:0 0 24px;">
<p style="color:#92400e;margin:0;font-size:14px;font-weight:600;">⚠️ What happens if you don't renew?</p>
<ul style="color:#92400e;font-size:14px;margin:8px 0 0;padding-left:20px;line-height:1.8;">
<li>Your branches stay open for 7 days after the plan ends</li>
<li>Then they are locked: no new members, sales or plans</li>
<li>Members can still check in for 7 more days after the lock</li>
</ul>
</div>
<p style="color:#6b7280;font-size:13px;">To renew, open My Subscription in the GymsEra app.</p>
<p style="color:#374151;font-size:15px;margin:24px 0 0;">Best regards,<br><strong>GymsEra Platform Team</strong></p>
</td></tr>
<tr><td style="background:#f9fafb;padding:20px 40px;text-align:center;border-top:1px solid #e5e7eb;">
<p style="color:#9ca3af;font-size:12px;margin:0;">Need help? Contact us at <a href="mailto:support@gymsera.com" style="color:#f59e0b;">support@gymsera.com</a></p>
</td></tr>
</table></td></tr></table></body></html>`;

  await sendMail({
    to,
    subject: `⚠️ Action Required: Your ${packageName} subscription expires in 2 days`,
    html,
    text: `Hi ${fullName}, your ${packageName} subscription for ${organizationName} expires on ${formattedEnd}. Please renew to keep your account active.`,
  });
};

// ── Tenant account auto-suspended (subscription expired) ──────────────────────
const sendTenantSubscriptionSuspendedEmail = async (to, fullName, { organizationName, packageName, endDate }) => {
  const formattedEnd = endDate ? new Date(endDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '—';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08);">
<tr><td style="background:#dc2626;padding:36px 40px;text-align:center;">
<h1 style="color:#ffffff;margin:0;font-size:22px;font-weight:700;">🚫 Account Suspended</h1>
<p style="color:#fee2e2;margin:8px 0 0;font-size:14px;">Your platform subscription has expired</p>
</td></tr>
<tr><td style="padding:36px 40px;">
<p style="color:#374151;font-size:15px;margin:0 0 20px;">Hi <strong>${fullName}</strong>,</p>
<p style="color:#374151;font-size:15px;line-height:1.6;margin:0 0 24px;">Your <strong>${packageName}</strong> subscription for <strong>${organizationName}</strong> expired on <strong>${formattedEnd}</strong>. Your account has been automatically suspended.</p>
<div style="background:#fee2e2;border:1px solid #fca5a5;border-radius:8px;padding:20px;margin:0 0 24px;">
<p style="color:#991b1b;margin:0;font-size:14px;font-weight:600;">What this means:</p>
<ul style="color:#991b1b;font-size:14px;margin:8px 0 0;padding-left:20px;line-height:1.8;">
<li>Your gym listings are now hidden from public search</li>
<li>Platform access has been restricted</li>
<li>Your data is safe and preserved</li>
</ul>
</div>
<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:20px;margin:0 0 24px;">
<p style="color:#166534;margin:0;font-size:14px;font-weight:600;">✅ Restore your account</p>
<p style="color:#166534;font-size:14px;margin:8px 0 0;">Contact your platform administrator to renew your subscription. Once renewed, your account and all listings will be automatically reactivated.</p>
</div>
<p style="color:#374151;font-size:15px;margin:24px 0 0;">Best regards,<br><strong>GymsEra Platform Team</strong></p>
</td></tr>
<tr><td style="background:#f9fafb;padding:20px 40px;text-align:center;border-top:1px solid #e5e7eb;">
<p style="color:#9ca3af;font-size:12px;margin:0;">Need help? Contact us at <a href="mailto:support@gymsera.com" style="color:#dc2626;">support@gymsera.com</a></p>
</td></tr>
</table></td></tr></table></body></html>`;

  await sendMail({
    to,
    subject: `🚫 Account Suspended: ${organizationName} subscription expired`,
    html,
    text: `Hi ${fullName}, your ${packageName} subscription for ${organizationName} expired on ${formattedEnd}. Your account has been suspended. Please contact your administrator to renew.`,
  });
};

// ── Tenant account reactivated (new subscription assigned) ────────────────────
const sendTenantAccountReactivatedEmail = async (to, fullName, { organizationName, packageName, endDate }) => {
  const formattedEnd = endDate ? new Date(endDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '—';
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.08);">
<tr><td style="background:#16a34a;padding:36px 40px;text-align:center;">
<h1 style="color:#ffffff;margin:0;font-size:22px;font-weight:700;">✅ Account Reactivated</h1>
<p style="color:#bbf7d0;margin:8px 0 0;font-size:14px;">Your subscription has been renewed successfully</p>
</td></tr>
<tr><td style="padding:36px 40px;">
<p style="color:#374151;font-size:15px;margin:0 0 20px;">Hi <strong>${fullName}</strong>,</p>
<p style="color:#374151;font-size:15px;line-height:1.6;margin:0 0 24px;">Great news! Your <strong>${packageName}</strong> subscription for <strong>${organizationName}</strong> has been renewed and your account is now fully active until <strong>${formattedEnd}</strong>.</p>
<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:20px;margin:0 0 24px;">
<p style="color:#166534;margin:0;font-size:14px;font-weight:600;">✅ Everything is restored:</p>
<ul style="color:#166534;font-size:14px;margin:8px 0 0;padding-left:20px;line-height:1.8;">
<li>Your gym listings are live and visible to members</li>
<li>Full platform access restored</li>
<li>All your data and settings preserved</li>
</ul>
</div>
<p style="color:#374151;font-size:15px;margin:24px 0 0;">Best regards,<br><strong>GymsEra Platform Team</strong></p>
</td></tr>
<tr><td style="background:#f9fafb;padding:20px 40px;text-align:center;border-top:1px solid #e5e7eb;">
<p style="color:#9ca3af;font-size:12px;margin:0;">Need help? Contact us at <a href="mailto:support@gymsera.com" style="color:#16a34a;">support@gymsera.com</a></p>
</td></tr>
</table></td></tr></table></body></html>`;

  await sendMail({
    to,
    subject: `✅ Account Reactivated: ${organizationName} is back online`,
    html,
    text: `Hi ${fullName}, your ${packageName} subscription for ${organizationName} has been renewed. Your account is active until ${formattedEnd}.`,
  });
};

// ── Host plan changes (P7c item 7, NEW-176, R-82) ────────────────────────────
// One layout for the plan notices below. Every value is escaped: names come from users.
const _escapeHtml = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
const _formatDay = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : null);
const _hostPlanNotice = ({ fullName, heading, color, paragraphs }) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;">
<tr><td style="background:${color};padding:28px 40px;"><h1 style="color:#ffffff;margin:0;font-size:21px;">${_escapeHtml(heading)}</h1></td></tr>
<tr><td style="padding:32px 40px;">
<p style="color:#374151;font-size:15px;margin:0 0 16px;">Hi ${_escapeHtml(fullName)},</p>
${paragraphs.map((t) => `<p style="color:#374151;font-size:15px;line-height:1.6;margin:0 0 16px;">${_escapeHtml(t)}</p>`).join('\n')}
<p style="color:#374151;font-size:15px;margin:16px 0 0;">GymsEra</p>
</td></tr></table></td></tr></table></body></html>`;

const _lockSentence = (lockDate) =>
  lockDate
    ? `Your branches stay open until ${lockDate}. After that they are locked: no new members, sales or plans. Members can still check in for 7 more days.`
    : 'Your branches are locked: no new members, sales or plans. Members can still check in for 7 days after the lock.';

/** The plan has expired: its own template (the "expires in 2 days" warning was sent again before P7c). */
const sendTenantSubscriptionExpiredEmail = async (to, fullName, { organizationName, endDate, branchesLockAt }) => {
  const ended = _formatDay(endDate);
  const paragraphs = [
    `The GymsEra plan for ${organizationName} ${ended ? `ended on ${ended}` : 'has ended'}.`,
    _lockSentence(_formatDay(branchesLockAt)),
    'Choose a plan in the GymsEra app (Profile, My Subscription) to keep everything open.',
  ];
  await sendMail({
    to,
    subject: `Your GymsEra plan for ${organizationName} has ended`,
    html: _hostPlanNotice({ fullName, heading: 'Your plan has ended', color: '#dc2626', paragraphs }),
    text: `Hi ${fullName},\n\n${paragraphs.join('\n\n')}\n\nGymsEra`,
  });
};

/**
 * The provider changed what the plan covers: kind 'on_hold' (a renewal payment failed),
 * 'refunded' (refund or chargeback) or 'downgraded' (the smaller plan took effect).
 */
const sendTenantPlanChangedEmail = async (to, fullName, { kind, organizationName, storeName, branchCount, branchesLockAt }) => {
  const lock = _lockSentence(_formatDay(branchesLockAt));
  const content = {
    on_hold: {
      subject: `Payment problem: your GymsEra plan for ${organizationName} is on hold`,
      heading: 'Your plan is on hold',
      paragraphs: [
        `${storeName || 'Your store'} couldn't take the renewal payment for ${organizationName}, so the plan is on hold.`,
        `Update your payment method in ${storeName || 'your store account'} to get it back.`,
        lock,
      ],
    },
    refunded: {
      subject: `Your GymsEra plan for ${organizationName} was refunded`,
      heading: 'Your plan was refunded',
      paragraphs: [`The plan for ${organizationName} was refunded, so it no longer covers your branches.`, lock, 'Choose a plan in the GymsEra app to keep everything open.'],
    },
    downgraded: {
      subject: `Your GymsEra plan for ${organizationName} now covers ${branchCount} ${branchCount === 1 ? 'branch' : 'branches'}`,
      heading: 'Your plan has changed',
      paragraphs: [
        `The plan for ${organizationName} now covers ${branchCount} ${branchCount === 1 ? 'branch' : 'branches'}.`,
        'If you have more active branches than that, the extra ones are locked after 7 days, starting with the ones you did not choose to keep.',
      ],
    },
  }[kind];
  if (!content) throw new Error(`Unknown plan change: ${kind}`);
  await sendMail({
    to,
    subject: content.subject,
    html: _hostPlanNotice({ fullName, heading: content.heading, color: '#f59e0b', paragraphs: content.paragraphs }),
    text: `Hi ${fullName},\n\n${content.paragraphs.join('\n\n')}\n\nGymsEra`,
  });
};

const sendTenantInvitationEmail = async (to, fullName, organizationName, inviteUrl) => {
  await sendMail({
    to,
    subject: `GymsEra — Invitation to manage ${organizationName}`,
    text: `Hi ${fullName},\n\nYou have been invited to manage ${organizationName} on GymsEra.\n\nPlease click the link below to accept the invitation and activate your account:\n${inviteUrl}\n\nThis invitation link expires in 7 days.\n\nIf you did not expect this invitation, please ignore this email.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">Gym Business Invitation</h2>
        <p>Hi <strong>${fullName}</strong>,</p>
        <p>You have been invited to set up and manage <strong>${organizationName}</strong> on the GymsEra platform.</p>
        <p>Please click the button below to accept your invitation, verify your email, and activate your account:</p>
        <div style="margin:28px 0;text-align:center">
          <a href="${inviteUrl}" style="background:#e94560;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:6px;font-weight:bold;display:inline-block">Accept Invitation</a>
        </div>
        <p style="color:#666;font-size:14px">Or copy and paste this link into your browser:<br><a href="${inviteUrl}" style="color:#e94560">${inviteUrl}</a></p>
        <p style="color:#999;font-size:12px;margin-top:24px">This invitation expires in 7 days. If you did not expect this invitation, please disregard this email.</p>
      </div>`,
  });
};

const sendFamilyInvitationEmail = async (to, payerName, planName, invitationPath) => {
  const base = (process.env.APP_URL || process.env.FRONTEND_URL || 'https://gymsera.com').replace(/\/+$/, '');
  const url = `${base}${invitationPath}`;
  if (!smtpConfig.auth.user) return false;
  try {
    await mailTransport.send({
      from: smtpConfig.from, to,
      subject: 'GymsEra — family membership invitation',
      text: `You have a family membership invitation from ${payerName} for ${planName}. Open GymsEra to review and accept or decline: ${url}`,
      html: `<p>You have a family membership invitation from <strong>${esc(payerName)}</strong> for <strong>${esc(planName)}</strong>.</p><p><a href="${url}">Review invitation</a> in GymsEra. You may accept or decline it there.</p>`,
    });
    return true;
  } catch (err) {
    console.error('[Email] Family invitation email was not sent:', err.message);
    return false;
  }
};

const sendFamilyInvitationUpdateEmail = async (to, event, personName, planName, familyId = null, { businessId = null, branchId = null } = {}) => {
  const content = {
    accepted: ['Family invitation accepted', `${personName} accepted the family invitation for ${planName}.`],
    declined: ['Family invitation declined', `${personName} declined the family invitation for ${planName}.`],
    expired: ['Family invitation expired', `The family invitation for ${planName} expired.`],
    removed: ['Family invitation removed', `${personName} removed your invitation to ${planName}.`],
    family_payment_failed: ['Family payment was not completed', `A payment for ${planName} was not completed.`],
    family_activated: ['Family membership activated', `The family membership for ${planName} is active.`],
    family_renewed: ['Family membership renewed', `The family membership for ${planName} has been renewed.`],
    family_member_added: ['Family member added', `A person was added to the family membership for ${planName}.`],
    family_member_removed: ['Family member removed', `A person was removed from the family membership for ${planName}.`],
    family_member_replaced: ['Family member replaced', `A family membership slot in ${planName} has a new member.`],
    family_member_frozen: ['Family member frozen', `A family member's membership in ${planName} has been frozen.`],
    family_cancelled: ['Family membership cancelled', `The family membership for ${planName} has been cancelled.`],
    family_refunded: ['Family membership refunded', `The family membership for ${planName} was cancelled after a full refund.`],
    family_expired: ['Family membership expired', `The family membership for ${planName} has expired.`],
  }[event];
  if (!content || !smtpConfig.auth.user) return false;
  const base = (process.env.APP_URL || process.env.FRONTEND_URL || 'https://gymsera.com').replace(/\/+$/, '');
  const familyParams = new URLSearchParams();
  if (businessId) familyParams.set('businessId', businessId);
  if (branchId) familyParams.set('branchId', branchId);
  const familyQuery = familyParams.toString();
  const familyLink = familyId ? `${base}/traveler/families/${encodeURIComponent(familyId)}${familyQuery ? `?${familyQuery}` : ''}` : null;
  try {
    await mailTransport.send({ from: smtpConfig.from, to, subject: `GymsEra — ${content[0]}`, text: `${content[1]}${familyLink ? ` Open GymsEra: ${familyLink}` : ''}`, html: `<p>${esc(content[1])}</p>${familyLink ? `<p><a href="${esc(familyLink)}">Open family membership</a> in GymsEra.</p>` : ''}` });
    return true;
  } catch (err) {
    console.error('[Email] Family invitation update email was not sent:', err.message);
    return false;
  }
};

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' };
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/**
 * UX-22 (option B): tells someone they now have access to a gym and where to sign in.
 * A new account gets a link to choose a password (the e-mail never carries a password); an existing
 * account gets a sign-in link. Resolves true only when the message was really handed to the mail server:
 * false when SMTP is not configured or sending failed, so the caller can fall back to telling the host.
 * Never throws: the invite itself must not fail because mail did.
 */
const sendTeamWelcomeEmail = async ({ to, fullName, gymName, roleName, scopeText, newAccount }) => {
  const webUrl = (process.env.APP_URL || process.env.FRONTEND_URL || 'https://gymsera.com').replace(/\/+$/, '');
  const link = newAccount ? `${webUrl}/auth/forgot-password` : `${webUrl}/auth/login`;
  const action = newAccount ? 'Set your password' : 'Sign in';
  const steps = newAccount
    ? 'Open the link, enter this e-mail address and choose "Forgot password" to set your own password, then sign in.'
    : 'Sign in with the e-mail address and password you already use on GymsEra.';
  try {
    const info = await sendMail({
      to,
      subject: `Welcome to ${gymName} on GymsEra: your access is ready`,
      text: `Hi ${fullName},\n\nYou now have ${roleName} access at ${gymName} (${scopeText}) on GymsEra.\n\n${steps}\n${action}: ${link}\n\nYou can also use the GymsEra mobile app.\n\nIf you did not expect this, ignore this e-mail or contact ${gymName}.`,
      html: `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:0 auto;padding:32px">
        <h2 style="color:#1a1a2e">Your access is ready</h2>
        <p>Hi <strong>${esc(fullName)}</strong>,</p>
        <p>You now have <strong>${esc(roleName)}</strong> access at <strong>${esc(gymName)}</strong> (${esc(scopeText)}) on GymsEra.</p>
        <p>${esc(steps)}</p>
        <div style="margin:28px 0;text-align:center">
          <a href="${link}" style="background:#e94560;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:6px;font-weight:bold;display:inline-block">${action}</a>
        </div>
        <p style="color:#666;font-size:14px">Or copy this link: <a href="${link}" style="color:#e94560">${link}</a></p>
        <p style="color:#999;font-size:12px;margin-top:24px">You can also use the GymsEra mobile app. If you did not expect this e-mail, ignore it or contact ${esc(gymName)}.</p>
      </div>`,
    });
    return Boolean(info);
  } catch (err) {
    console.error(`[Email] Team welcome to ${to} not sent:`, err.message);
    return false;
  }
};

module.exports = {
  mailTransport,
  sendTeamWelcomeEmail,
  sendOtpEmail,
  sendPasswordResetEmail,
  sendReferralInvitationEmail,
  sendTenantApprovedEmail,
  sendTenantRejectedEmail,
  sendSubscriptionActivatedEmail,
  sendSubscriptionRenewedEmail,
  sendSubscriptionExpiringSoonEmail,
  sendSubscriptionExpiredEmail,
  sendPaymentFailedEmail,
  sendPlatformInvoiceReminderEmail,
  sendPlatformInvoicePaidEmail,
  sendTenantSubscriptionWarningEmail,
  sendTenantSubscriptionExpiredEmail,
  sendTenantPlanChangedEmail,
  sendTenantSubscriptionSuspendedEmail,
  sendTenantAccountReactivatedEmail,
  sendTenantInvitationEmail,
  sendFamilyInvitationEmail,
  sendFamilyInvitationUpdateEmail,
  sendMail,
};
