import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomic, saveSetting, setting } from './store.mjs';

const currentStatuses = new Set(['active','trialing','past_due','unpaid','paused']);
const billingIntervals = new Set(['day','week','month','year']);
const sourceId = /^[A-Za-z0-9_-]{1,128}$/;
const loadJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export function readSubscriptionArchive(directory) {
  const { exportedAt } = loadJson(join(directory, 'export-logs/subscriptions-and-templates-manifest.json'));
  const { data, totalCount } = loadJson(join(directory, 'commerce/subscriptions-refresh.json'));
  const { subscriptions: providerRows } = loadJson(join(directory, 'commerce/stripe-subscription-map.json'));
  const { location } = loadJson(join(directory, 'account/location.json'));
  if (!Array.isArray(data) || data.length !== totalCount ||
      data.some((item) => item.altId !== location.id || item.altType !== 'location')) {
    throw new Error('Expected a complete HighLevel subscription export for one location.');
  }

  const providerById = new Map(providerRows.map((item) => [item.highlevel_subscription_id, item]));
  const subscriptions = data.filter((item) => item.liveMode === true && currentStatuses.has(item.status)).map((item) => {
    const stripe = providerById.get(item._id);
    const matched = stripe?.stripe_subscription_id === item.subscriptionId && stripe?.live_mode === true &&
      stripe?.stripe_snapshot_status === item.status;
    const currency = item.currency.toUpperCase();
    const digits = new Intl.NumberFormat('en', { style:'currency', currency }).resolvedOptions().maximumFractionDigits;
    const recurring = item.recurringProduct?.price?.recurring;
    return {
      id:item._id, sourceContact:item.contactId, customer:item.contactName || '',
      provider:item.paymentProviderType, providerId:item.subscriptionId,
      status:item.status, product:item.recurringProduct?.product?.name || item.lineItemDetails?.name || '',
      currency, amountMinor:Math.round(item.amount * 10 ** digits),
      interval:recurring?.interval || '', intervalCount:recurring?.intervalCount ?? 1,
      periodEnd:matched ? stripe.stripe_snapshot_period_end_utc || null : null,
      endsAtPeriod:matched && stripe.stripe_snapshot_cancel_at_period_end === true,
    };
  });
  return { exportedAt, locationId:location.id, subscriptions };
}

export function importSubscriptions(db, snapshot) {
  const { exportedAt, locationId, subscriptions } = snapshot ?? {};
  const timestamp = Date.parse(exportedAt);
  if (!Number.isFinite(timestamp) || !sourceId.test(locationId ?? '') || !Array.isArray(subscriptions)) {
    throw new Error('Expected a dated HighLevel subscription snapshot.');
  }
  return atomic(db, () => {
    const location = setting(db, 'highLevelLocation');
    if (location !== locationId) throw new Error('The subscription snapshot belongs to a different HighLevel location.');
    const previous = setting(db, 'paymentSubscriptionsExportedAt');
    if (previous && Date.parse(previous) > timestamp) {
      throw new Error('The CRM already contains a newer subscription snapshot.');
    }
    const findContact = db.prepare('SELECT id FROM contacts WHERE source_id = ?');
    const upsert = db.prepare(`
      INSERT INTO payment_subscriptions
        (id, contact_id, customer, provider, provider_id, status, product, currency, amount_minor,
         interval, interval_count, period_end, ends_at_period, active_snapshot)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(id) DO UPDATE SET contact_id=excluded.contact_id, customer=excluded.customer,
        provider=excluded.provider, provider_id=excluded.provider_id, status=excluded.status,
        product=excluded.product, currency=excluded.currency, amount_minor=excluded.amount_minor,
        interval=excluded.interval, interval_count=excluded.interval_count, period_end=excluded.period_end,
        ends_at_period=excluded.ends_at_period, active_snapshot=1
    `);
    db.exec('UPDATE payment_subscriptions SET active_snapshot=0 WHERE active_snapshot=1');
    const ids = new Set();
    let linked = 0;
    for (const row of subscriptions) {
      if (!row || !sourceId.test(row.id ?? '') || ids.has(row.id) ||
          !sourceId.test(row.sourceContact ?? '') || !sourceId.test(row.providerId ?? '') ||
          !currentStatuses.has(row.status) || !/^[A-Z]{3}$/.test(row.currency ?? '') ||
          !Number.isSafeInteger(row.amountMinor) || row.amountMinor < 0 ||
          (row.interval && !billingIntervals.has(row.interval)) || !Number.isInteger(row.intervalCount) || row.intervalCount < 1 ||
          (row.periodEnd !== null && !Number.isFinite(Date.parse(row.periodEnd))) ||
          ['customer','product','provider','interval'].some((key) => typeof row[key] !== 'string')) {
        throw new Error('The subscription snapshot contains an invalid or duplicate record.');
      }
      ids.add(row.id);
      const contact = findContact.get(row.sourceContact)?.id ?? null;
      if (contact) linked++;
      upsert.run(row.id, contact, row.customer, row.provider, row.providerId, row.status, row.product,
        row.currency, row.amountMinor, row.interval, row.intervalCount, row.periodEnd, row.endsAtPeriod ? 1 : 0);
    }
    saveSetting(db, 'paymentSubscriptionsExportedAt', new Date(timestamp).toISOString());
    return { imported:ids.size, linked, exportedAt:new Date(timestamp).toISOString() };
  });
}

export function listSubscriptions(db) {
  const subscriptions = db.prepare(`
    SELECT COALESCE(c.name, s.customer) AS customer, c.email, s.contact_id AS contactId,
      s.provider, s.provider_id AS providerId, s.status, s.product, s.currency, s.amount_minor AS amountMinor,
      s.interval, s.interval_count AS intervalCount, s.period_end AS periodEnd, s.ends_at_period AS endsAtPeriod
    FROM payment_subscriptions s LEFT JOIN contacts c ON c.id = s.contact_id WHERE s.active_snapshot = 1
    ORDER BY s.period_end IS NULL, s.period_end, s.id
  `).all();
  return { subscriptions, exportedAt:setting(db, 'paymentSubscriptionsExportedAt') };
}
