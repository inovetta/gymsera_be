/**
 * NEW-336: a traveller cancelled their own subscription (POST /subscriptions/:id/cancel). Tell the host side:
 * the owner, and every staff member who holds `subscriptions.view` at that branch. One notification each through
 * notifications.service#createNotification (in-app row, socket, push). A staff cancel sends nothing.
 *
 * The cancel is already committed when this runs: nothing here may throw to the caller.
 */
const refundService = require('./subscription-refund.service');

/** First name and the initial of the last one ("Ayesha K."): the host list needs no full name in a push. */
const shortName = (fullName) => {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'A member';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${Array.from(parts[parts.length - 1])[0].toUpperCase()}.`;
};

/** The owner and the staff who may see subscriptions at the branch; never the person who cancelled. */
const recipientsFor = async (tenantDb, organizationId, branchId, cancelledBy) => {
  const { Tenant } = require('../models/platform');
  const accessService = require('./access.service');
  const { RoleAssignment } = tenantDb.models;

  const tenant = await Tenant.findByPk(organizationId, { attributes: ['id', 'ownerUserId'] });
  const recipients = new Set();
  if (tenant && tenant.ownerUserId) recipients.add(tenant.ownerUserId);

  const assignments = await RoleAssignment.findAll({ where: { status: 'ACTIVE' }, attributes: ['userId'] });
  for (const userId of new Set(assignments.map((a) => a.userId).filter(Boolean))) {
    if (recipients.has(userId)) continue;
    try {
      const grants = await accessService.resolve(tenantDb, organizationId, userId, branchId);
      if (grants.has('subscriptions.view')) recipients.add(userId);
    } catch (err) {
      console.warn('[member-cancel-notice] permission resolution failed:', err.message);
    }
  }
  recipients.delete(cancelledBy);
  return [...recipients];
};

const notifyHostOfMemberCancel = async ({ tenantDb, organizationId, subscription, businessId = null }) => {
  try {
    const { User } = require('../models/platform');
    const notificationsService = require('./notifications.service');
    const { MembershipPlan, Branch } = tenantDb.models;

    const [member, plan, branch] = await Promise.all([
      User.findByPk(subscription.userId, { attributes: ['id', 'fullName'] }),
      MembershipPlan.findByPk(subscription.membershipPlanId, { attributes: ['id', 'name'] }),
      subscription.branchId ? Branch.findByPk(subscription.branchId, { attributes: ['id', 'businessId', 'branchName'] }) : null,
    ]);
    const memberName = shortName(member && member.fullName);
    const planName = plan ? plan.name : null;
    let refundRequestable = false;
    try {
      refundRequestable = Boolean((await refundService.memberStatus(tenantDb, subscription)).canRequest);
    } catch (err) {
      console.warn('[member-cancel-notice] refund status failed:', err.message);
    }

    const metadataJson = {
      event: 'subscription_updated',
      organizationId,
      businessId: (branch && branch.businessId) || businessId,
      branchId: subscription.branchId || null,
      subscriptionId: subscription.id,
      planName,
      memberName,
      endDate: subscription.endDate,
      refundRequestable,
      cancelledAt: new Date(subscription.cancelledAt).toISOString(),
    };
    const message = `${memberName} cancelled ${planName ? `their ${planName} membership` : 'their membership'}`
      + `${branch ? ` at ${branch.branchName}` : ''}.${refundRequestable ? ' They can ask for a refund.' : ''}`;

    for (const userId of await recipientsFor(tenantDb, organizationId, subscription.branchId, subscription.userId)) {
      try {
        await notificationsService.createNotification({
          userId,
          role: 'host',
          type: 'subscription_cancelled_by_member',
          title: 'Membership cancelled',
          message,
          deepLink: '/host/subscriptions',
          metadataJson,
        });
      } catch (err) {
        console.warn('[member-cancel-notice] notification failed:', err.message);
      }
    }
  } catch (err) {
    console.warn('[member-cancel-notice] failed:', err.message);
  }
};

module.exports = { notifyHostOfMemberCancel, recipientsFor, shortName };
