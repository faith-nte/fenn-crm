import { createHash, randomUUID } from 'node:crypto';
import { stripeTransport } from './stripe-billing.mjs';

const LIVE_IMPORT_ACCOUNT = 'acct_1RbIZoGPQyZSMzzW';
const REMOTE = /^sub_[A-Za-z0-9]+$/;
const ACCOUNT = /^acct_[A-Za-z0-9]+$/;
const ITEM = /^si_[A-Za-z0-9]+$/;
const PRICE = /^price_[A-Za-z0-9]+$/;
const PRODUCT = /^prod_[A-Za-z0-9]+$/;
const CUSTOMER = /^cus_[A-Za-z0-9]+$/;
const fail = message => { throw new Error(message); };
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const objectId = (value, pattern) => {
  const result = typeof value === 'string' ? value : value?.id;
  if (!pattern.test(result || '')) fail('Invalid Stripe identifier.');
  return result;
};
const emailEqual = (a,b) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase() && a.includes('@');
const now = () => Date.now();
const itemShape = item => {
  const p = item?.price, r = p?.recurring;
  if (!p || !r || !ITEM.test(item.id || '') || !PRICE.test(p.id || '') ||
      p.currency !== 'gbp' || p.billing_scheme !== 'per_unit' || r.usage_type !== 'licensed' ||
      !['day','week','month','year'].includes(r.interval) ||
      !Number.isSafeInteger(r.interval_count) || r.interval_count < 1 ||
      !Number.isSafeInteger(p.unit_amount) || p.unit_amount < 50 || p.unit_amount > 99999999 ||
      !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 999 ||
      !PRODUCT.test(typeof p.product === 'string' ? p.product : p.product?.id || '')) {
    fail('This subscription uses unsupported pricing. Review it in Stripe.');
  }
  return {
    itemId:item.id, priceId:p.id, productId:objectId(p.product,PRODUCT),
    unitAmount:p.unit_amount, quantity:item.quantity, interval:r.interval, intervalCount:r.interval_count,
    taxBehavior:['inclusive','exclusive','unspecified'].includes(p.tax_behavior) ? p.tax_behavior : 'unspecified',
    periodEnd:Number.isSafeInteger(item.current_period_end) ? item.current_period_end : null
  };
};

export function migrateSubscriptionEditor(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS stripe_subscription_editor_state (
    mode TEXT NOT NULL, account_id TEXT NOT NULL, provider_id TEXT NOT NULL, display_json TEXT NOT NULL,
    verified_at INTEGER NOT NULL, PRIMARY KEY(mode, account_id, provider_id)
  );
  CREATE TABLE IF NOT EXISTS stripe_subscription_editor_audit (
    id TEXT PRIMARY KEY, mode TEXT NOT NULL, account_id TEXT NOT NULL, provider_id TEXT NOT NULL,
    source TEXT NOT NULL, source_id TEXT NOT NULL, before_json TEXT NOT NULL, desired_json TEXT NOT NULL,
    status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );`);
}

export function subscriptionEditorService(db,{config,request=stripeTransport(config),importedAccount=LIVE_IMPORT_ACCOUNT,clock=now} = {}) {
  const previews = new Map(), locks = new Set();
  const safeDashboard = (mode, account, sub) => ACCOUNT.test(account || '') && REMOTE.test(sub || '')
    ? 'https://dashboard.stripe.com/'+account+(mode==='test'?'/test':'')+'/subscriptions/'+sub
    : null;
  function sourceRecord(source,id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) fail('Invalid subscription reference.');
    if (source === 'imported') {
      if (!REMOTE.test(id)) fail('Invalid imported Stripe subscription.');
      const rows=db.prepare(`SELECT s.provider_id,s.contact_id,s.customer,s.product,s.currency,s.amount_minor,s.interval,s.interval_count,s.status,s.period_end,s.ends_at_period,c.email
        FROM payment_subscriptions s LEFT JOIN contacts c ON c.id=s.contact_id
        WHERE lower(s.provider)='stripe' AND s.provider_id=? AND s.active_snapshot=1`).all(id);
      if (rows.length!==1) fail('Imported subscription not found or is ambiguous.');
      const r=rows[0];
      return {source,id,mode:'live',accountId:importedAccount,providerId:r.provider_id,contactId:r.contact_id,
        email:r.email,description:r.product||'Subscription',currency:r.currency.toLowerCase(),amountMinor:r.amount_minor,
        interval:r.interval,intervalCount:r.interval_count,status:r.status,periodEnd:r.period_end,endsAtPeriod:!!r.ends_at_period,
        customerName:r.customer};
    }
    if (source !== 'managed') fail('Unknown subscription source.');
    const r=db.prepare(`SELECT r.*, c.email,c.name AS customer_name FROM stripe_billing_records r
      JOIN contacts c ON c.id=r.contact_id WHERE r.id=? AND r.kind='subscription'`).get(id);
    if (!r) fail('Subscription not found.');
    return {source,id,mode:r.mode,accountId:r.account_id,providerId:r.subscription_id,customerId:r.customer_id,
      contactId:r.contact_id,email:r.email,description:r.description,currency:r.currency,amountMinor:r.amount_minor,
      interval:r.period,intervalCount:1,status:r.status,customerName:r.customer_name};
  }
  function localView(record,reason) {
    return {source:record.source,id:record.id,mode:record.mode,description:record.description,
      currency:record.currency,amountMinor:record.amountMinor,interval:record.interval,intervalCount:record.intervalCount,
      status:record.status,periodEnd:record.periodEnd||null,endsAtPeriod:!!record.endsAtPeriod,
      editable:false,verified:false,reason,dashboardUrl:safeDashboard(record.mode,record.accountId,record.providerId)};
  }
  async function accountFor(record) {
    if (!config?.configured || config.mode !== record.mode) fail('Connect the correct Stripe '+record.mode+' account first.');
    if (!record.accountId || !ACCOUNT.test(record.accountId)) fail('Stripe account is not linked.');
    const account=await request('GET','/account');
    if (account.id !== record.accountId) fail('Stripe account mismatch. No billing changes were made.');
    return account.id;
  }
  async function fetchSubscription(record,accountId) {
    if (!record.providerId || !REMOTE.test(record.providerId)) fail('There is not yet an active Stripe subscription.');
    const s=await request('GET','/subscriptions/'+record.providerId,{'expand[]':'items.data.price.product'});
    if (s.id!==record.providerId || s.livemode!==(record.mode==='live')) fail('Stripe subscription identity or mode mismatch.');
    const cid=objectId(s.customer,CUSTOMER);
    if (record.customerId && record.customerId!==cid) fail('Stripe customer mismatch.');
    const customer=await request('GET','/customers/'+cid);
    if (customer.id!==cid || customer.deleted || !emailEqual(customer.email,record.email)) fail('Stripe customer email does not match the CRM. Review in Stripe.');
    if (!s.items || s.items.has_more || !Array.isArray(s.items.data) || s.items.data.length!==1) fail('Multi-item subscriptions must be reviewed in Stripe.');
    const item=itemShape(s.items.data[0]);
    const description=typeof s.description==='string' && s.description.trim() ? s.description : record.description;
    const periodEnd=item.periodEnd || (Number.isSafeInteger(s.current_period_end)?s.current_period_end:null);
    const view={source:record.source,id:record.id,mode:record.mode,accountId,providerId:record.providerId,
      description,currency:'gbp',amountMinor:item.unitAmount*item.quantity,unitAmount:item.unitAmount,
      quantity:item.quantity,interval:item.interval,intervalCount:item.intervalCount,status:s.status,
      periodEnd:periodEnd?new Date(periodEnd*1000).toISOString():null,endsAtPeriod:!!s.cancel_at_period_end,
      editable:false,verified:true,dashboardUrl:safeDashboard(record.mode,accountId,record.providerId)};
    // Prevent resets/proration for conditions where simple same-cycle changes are unsafe.
    const canEdit=s.status==='active' && !!periodEnd && periodEnd*1000>clock()+60000 &&
      !s.schedule && !s.pending_update && !s.pause_collection && !s.trial_end &&
      (!s.cancel_at || (s.cancel_at_period_end && s.cancel_at===periodEnd));
    view.editable=!!canEdit && config?.subscriptionWrites===true;
    if (!canEdit) view.reason='Only active, unscheduled, fixed-price subscriptions with a current renewal period can be edited here. Review other cases in Stripe.';
    else if(config?.subscriptionWrites!==true) view.reason='Stripe subscription write access is not enabled in the CRM. You can review the verified details or open Stripe to edit.';
    const fingerprint=hash({accountId,mode:record.mode,id:s.id,customer:cid,description:s.description||'',status:s.status,
      item,periodEnd,endsAtPeriod:!!s.cancel_at_period_end,cancelAt:s.cancel_at||null,anchor:s.billing_cycle_anchor||null,
      schedule:s.schedule||null,pending:s.pending_update||null,pause:s.pause_collection||null,trialEnd:s.trial_end||null});
    return {view,item,fingerprint,s};
  }
  function writeVerified(record,v) {
    if (!v.verified) return;
    const data={description:v.description,amountMinor:v.amountMinor,currency:v.currency,interval:v.interval,
      intervalCount:v.intervalCount,status:v.status,periodEnd:v.periodEnd,endsAtPeriod:v.endsAtPeriod,unitAmount:v.unitAmount,quantity:v.quantity};
    db.prepare(`INSERT INTO stripe_subscription_editor_state VALUES(?,?,?,?,?)
      ON CONFLICT(mode,account_id,provider_id) DO UPDATE SET display_json=excluded.display_json,verified_at=excluded.verified_at`)
      .run(record.mode,record.accountId,record.providerId,JSON.stringify(data),clock());
    if (record.source==='managed') {
      db.prepare(`UPDATE stripe_billing_records SET description=?, amount_minor=?,period=?,status=?,updated_at=?
        WHERE id=? AND mode=? AND account_id=? AND subscription_id=?`)
        .run(v.description,v.amountMinor,v.interval,v.status,clock(),record.id,record.mode,record.accountId,record.providerId);
    }
  }
  async function inspect(source,id) {
    const record=sourceRecord(source,id);
    if (!record.providerId) return localView(record,'Complete the Stripe checkout before editing this subscription.');
    if (!config?.configured || config.mode!==record.mode)
      return localView(record, 'This is a '+record.mode.toUpperCase()+' subscription. The CRM is connected to '+(config?.configured?config.mode.toUpperCase():'neither mode')+'. Open Stripe to edit it, or connect the correct account.');
    try {
      const account=await accountFor(record);
      const fresh=await fetchSubscription(record,account);
      writeVerified(record,fresh.view);
      return fresh.view;
    } catch (error) {
      return localView(record,error.message);
    }
  }
  function validateDesired(input,current) {
    if (typeof input.description!=='string' || !input.description.trim() || input.description.trim().length>200) fail('Enter a description between 1 and 200 characters.');
    if (!Number.isSafeInteger(input.unitAmount) || input.unitAmount<50 || input.unitAmount>99999999) fail('Enter a unit price in GBP between £0.50 and £999,999.99.');
    if (!Number.isSafeInteger(input.quantity)||input.quantity<1||input.quantity>999) fail('Quantity must be a whole number from 1 to 999.');
    if (typeof input.endsAtPeriod!=='boolean') fail('Choose a renewal setting.');
    if (input.interval!==current.interval || input.intervalCount!==current.intervalCount) fail('Billing frequency changes require review in Stripe; they may reset the billing date and charge immediately.');
    if (input.unitAmount*input.quantity>99999999) fail('Total recurring amount is too high.');
    return {description:input.description.trim(),unitAmount:input.unitAmount,quantity:input.quantity,
      endsAtPeriod:input.endsAtPeriod,interval:current.interval,intervalCount:current.intervalCount};
  }
  function trimPreviews() {
    for(const [id,value] of previews) if(value.expiresAt<=clock()) previews.delete(id);
    if(previews.size>=200) fail('Too many edit previews. Wait for older previews to expire.');
  }
  async function preview(input) {
    trimPreviews();
    const record=sourceRecord(input.source,input.id),accountId=await accountFor(record);
    const state=await fetchSubscription(record,accountId);
    if (!state.view.editable) fail(state.view.reason);
    const desired=validateDesired(input,state.view);
    if (desired.description===state.view.description&&desired.unitAmount===state.item.unitAmount&&desired.quantity===state.item.quantity&&desired.endsAtPeriod===state.view.endsAtPeriod)
      fail('Nothing has changed.');
    const token=randomUUID();
    const entry={token,record,accountId,fingerprint:state.fingerprint,desired,before:state.view,expiresAt:clock()+10*60*1000};
    previews.set(token,entry);
    return {token,expiresAt:entry.expiresAt,mode:record.mode,before:state.view,after:{...desired,amountMinor:desired.unitAmount*desired.quantity,periodEnd:state.view.periodEnd},
      effect:'No immediate proration or billing-cycle reset. The new recurring subtotal applies at the next renewal, before discounts and tax. If cancellation is selected, the subscription ends at the current period end.'};
  }
  async function apply(input) {
    if (input.confirmation!=='apply' || typeof input.token!=='string') fail('Review and explicitly confirm this subscription change.');
    const e=previews.get(input.token);
    if (!e || e.expiresAt<=clock()) fail('This review expired. Refresh and preview the change again.');
    if (e.result) return e.result;
    const lock=e.accountId+'|'+e.record.providerId;
    if (locks.has(lock)) fail('Another edit is already in progress for this subscription.');
    locks.add(lock);
    try {
      const record=sourceRecord(e.record.source,e.record.id),accountId=await accountFor(record);
      if (accountId!==e.accountId||record.providerId!==e.record.providerId||record.mode!==e.record.mode) fail('Subscription mapping changed. Review again.');
      const fresh=await fetchSubscription(record,accountId);
      if (!fresh.view.editable||fresh.fingerprint!==e.fingerprint) fail('The Stripe subscription changed since review. Refresh and preview again.');
      const d=validateDesired(e.desired,fresh.view),item=fresh.item;
      const idem=suffix=>'fenn-sub-edit-'+hash([accountId,record.mode,record.providerId,e.token,suffix]);
      const auditBefore={description:fresh.view.description,unitAmount:item.unitAmount,quantity:item.quantity,interval:item.interval,intervalCount:item.intervalCount,status:fresh.view.status,endsAtPeriod:fresh.view.endsAtPeriod,periodEnd:fresh.view.periodEnd};
      db.prepare('INSERT OR IGNORE INTO stripe_subscription_editor_audit VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(e.token,record.mode,accountId,record.providerId,record.source,record.id,JSON.stringify(auditBefore),JSON.stringify(d),'applying',clock(),clock());
      try {
        let priceId=item.priceId;
        if(d.unitAmount!==item.unitAmount){
          const fields={currency:'gbp',unit_amount:d.unitAmount,product:item.productId,'recurring[interval]':item.interval,
            'recurring[interval_count]':item.intervalCount,'recurring[usage_type]':'licensed'};
          if(item.taxBehavior!=='unspecified') fields.tax_behavior=item.taxBehavior;
          const price=await request('POST','/prices',fields,idem('price'));
          priceId=objectId(price,PRICE);
        }
        const fields={proration_behavior:'none',billing_cycle_anchor:'unchanged'};
        if(d.description!==fresh.view.description) fields.description=d.description;
        if(d.endsAtPeriod!==fresh.view.endsAtPeriod) fields.cancel_at_period_end=d.endsAtPeriod;
        if(priceId!==item.priceId||d.quantity!==item.quantity) {
          fields['items[0][id]']=item.itemId;
          fields['items[0][price]']=priceId;
          fields['items[0][quantity]']=d.quantity;
        }
        // Price creation can take time. Re-read before performing the subscription write.
        const latest=await fetchSubscription(record,accountId);
        if(!latest.view.editable||latest.fingerprint!==e.fingerprint) fail('The Stripe subscription changed while preparing the update. Review again.');
        await request('POST','/subscriptions/'+record.providerId,fields,idem('subscription'));
        const verified=await fetchSubscription(record,accountId);
        const v=verified.view;
        if (verified.item.itemId!==item.itemId||verified.item.priceId!==priceId||v.unitAmount!==d.unitAmount||v.quantity!==d.quantity||
            v.description!==d.description||v.endsAtPeriod!==d.endsAtPeriod||v.periodEnd!==fresh.view.periodEnd) fail('Stripe response differs from the reviewed change. Refresh in Stripe before retrying.');
        writeVerified(record,v);
        db.prepare('UPDATE stripe_subscription_editor_audit SET status=?,updated_at=? WHERE id=?').run('applied',clock(),e.token);
        e.result={ok:true,subscription:v};
        return e.result;
      } catch (error) {
        db.prepare('UPDATE stripe_subscription_editor_audit SET status=?,updated_at=? WHERE id=?').run('review_required',clock(),e.token);
        fail('Update not confirmed. Check Stripe, then refresh before retrying. '+error.message);
      }
    } finally {locks.delete(lock);}
  }
  function overlayImported(payload) {
    if (!Array.isArray(payload.subscriptions)) return payload;
    return {...payload,subscriptions:payload.subscriptions.map(r=>{
      if (r.provider!=='stripe'||!REMOTE.test(r.providerId||'')) return r;
      const saved=db.prepare("SELECT display_json,verified_at FROM stripe_subscription_editor_state WHERE mode='live' AND account_id=? AND provider_id=?").get(importedAccount,r.providerId);
      if(!saved)return r;
      try {const state=JSON.parse(saved.display_json);return {...r,product:state.description,currency:state.currency.toUpperCase(),amountMinor:state.amountMinor,interval:state.interval,intervalCount:state.intervalCount,status:state.status,periodEnd:state.periodEnd,endsAtPeriod:state.endsAtPeriod,verifiedAt:saved.verified_at};}
      catch{return r;}
    })};
  }
  async function reconcileImported(providerId,accountId) {
    if (config.mode!=='live'||!config.configured||accountId!==importedAccount||!REMOTE.test(providerId||'')) return;
    const match=db.prepare("SELECT 1 FROM payment_subscriptions WHERE lower(provider)='stripe' AND provider_id=? AND active_snapshot=1").get(providerId);
    if(!match)return;
    const record=sourceRecord('imported',providerId);
    const verified=await fetchSubscription(record,accountId);
    writeVerified(record,verified.view);
  }
  return {inspect,preview,apply,overlayImported,reconcileImported};
}
