import { createHmac, timingSafeEqual } from 'node:crypto';

// A notice references the already pinned CRM job, never its provider key or recipient.
export const noticeTypes = {
  invoice_request: 'invoice.requested',
  invoice_due_7d: 'invoice.due_7d',
  invoice_due_24h: 'invoice.due_24h',
  invoice_overdue: 'invoice.overdue',
  payment_receipt: 'payment.receipt_requested',
  renewal_receipt: 'payment.renewal_receipt_requested',
  payment_failed: 'payment.failed',
  subscription_checkout: 'subscription.setup_requested',
  subscription_renewal: 'subscription.renewal_due',
  subscription_cancelled: 'subscription.cancellation_notice'
};
const sources = {
  marketing:'marketing', workflow:'workflow', email:'conversations',customer:'conversations', contact: 'contacts', appointment: 'bookings', opportunity: 'pipeline',
  invoice: 'billing', payment: 'billing', subscription: 'billing'
};
const types = new Set([
  'marketing.step','workflow.continue','email.received','customer.replied','contact.dnd_changed','contact.tags_changed','contact.tag_added','contact.tag_removed','contact.created','contact.updated','appointment.confirmed','appointment.released',
  'appointment.rescheduled','opportunity.created','opportunity.stage_changed',
  'invoice.created','invoice.opened','invoice.closed','payment.succeeded',
  'subscription.created','subscription.activated','subscription.cancelled',
  ...Object.values(noticeTypes)
]);
const identifier = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(v)
  && !/^(?:sk_|rk_|whsec_|ghp_|github_pat_|AKIA|ASIA|eyJ)/i.test(v);
const exact = (v,keys) => v && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v,k));
const invalid = () => { throw Error('Invalid native event'); };

export function validateEvent(e) {
  if (!exact(e,['eventId','eventType','schemaVersion','createdAt','sourceModule','recordId','correlationId','data'])
    || !types.has(e.eventType) || e.schemaVersion !== 1
    || sources[e.eventType.split('.')[0]] !== e.sourceModule
    || ![e.eventId,e.recordId,e.correlationId].every(identifier)
    || !Number.isSafeInteger(e.createdAt) || e.createdAt <= 0 || e.createdAt > 8640000000000000) invalid();
  if (e.sourceModule === 'pipeline') {
    if (!exact(e.data,['stage','version']) || !Number.isSafeInteger(e.data.version) || e.data.version < 1
      || !['new','qualified','consultation','proposal','won','lost'].includes(e.data.stage)) invalid();
  } else if (['contact.tag_added','contact.tag_removed'].includes(e.eventType)) {
    if(!exact(e.data,['tagId'])||!identifier(e.data.tagId))invalid();
  } else if (!exact(e.data,[])) invalid();
  return e;
}

// One explicitly scoped integration per key. Financial events only enter via Stripe.
export function authenticatedEvent(raw, signature, sentAt, {key,scope}, now=Date.now()) {
  if (!['contacts','bookings','pipeline'].includes(scope) || typeof key !== 'string' || key.length < 32
    || !Buffer.isBuffer(raw) || raw.length > 4096 || typeof signature !== 'string'
    || !/^[a-f0-9]{64}$/.test(signature) || typeof sentAt !== 'string'
    || !/^\d{13}$/.test(sentAt) || Math.abs(now-Number(sentAt)) > 300000) invalid();
  const digest = createHmac('sha256',key).update(sentAt+'.').update(raw).digest();
  if (!timingSafeEqual(digest,Buffer.from(signature,'hex'))) invalid();
  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { invalid(); }
  validateEvent(event);
  if (['contact.dnd_changed','contact.tags_changed','contact.tag_added','contact.tag_removed','workflow.continue'].includes(event.eventType) || event.sourceModule !== scope || event.createdAt > now+300000) invalid();
  return event;
}
