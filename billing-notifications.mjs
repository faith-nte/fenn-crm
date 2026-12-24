import {communicationAllowed} from './communication-policy.mjs';
import {jobDefinition} from './automation-definitions.mjs';
import {createHash} from 'node:crypto';
import {stripeTransport,verifyStripeEvent} from './stripe-billing.mjs';
import {migrateMarketingAutomation,chooseTemplate,templateVersion,renderTemplate,triggerDefinitions,audit,workflows,sampleContext} from './marketing-automation.mjs';
const DAY=86400, norm=v=>typeof v==='string'?v.trim().toLowerCase():'';
const remoteId=(v,p)=>typeof v==='string'&&new RegExp('^'+p+'[A-Za-z0-9]+$').test(v);
const objId=x=>typeof x==='string'?x:x?.id;
const clean=(v,fallback='')=>String(v||fallback).replace(/[\r\n\x00-\x1f]/g,' ').slice(0,240);
const date=s=>new Intl.DateTimeFormat('en-GB',{dateStyle:'long',timeZone:'Europe/London'}).format(s*1000);
const money=n=>new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP'}).format(n/100);
const emailOk=e=>/^\S+@\S+\.\S+$/.test(norm(e));
const digest=v=>createHash('sha256').update(v).digest('hex');
const uuid=k=>{const h=digest(k);return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-')};
export function safeStripeLink(s,kind){
 try{const u=new URL(s);if(u.protocol!=='https:'||u.port||u.username||u.password)return null;
 if(kind==='portal')return u.hostname==='billing.stripe.com'&&/^\/p\/login\/[A-Za-z0-9_-]+\/?$/.test(u.pathname)&&!u.search&&!u.hash?u.href:null;
 return (kind==='checkout'?u.hostname==='checkout.stripe.com':['invoice.stripe.com','pay.stripe.com'].includes(u.hostname))?u.href:null;
 }catch{return null}
}
export function safeCustomerPortalLink(session,customerId){
 if(session?.customer!==customerId)return null;
 try{const u=new URL(session.url);if(u.protocol!=='https:'||u.hostname!=='billing.stripe.com'||u.port||u.username||u.password||u.hash||u.pathname!=='/p/session'||[...u.searchParams.keys()].length!==1||!/^([A-Za-z0-9_-]{12,})$/.test(u.searchParams.get('secret')||''))return null;return u.href}catch{return null}
}
export const billingTemplates=[
 {id:'invoice_request',label:'Payment request',trigger:'One-off invoice finalised'},
 {id:'subscription_checkout',label:'Subscription setup',trigger:'Subscription checkout created'},
 {id:'payment_receipt',label:'Payment received',trigger:'Initial, renewal or one-off invoice paid'},
 {id:'subscription_renewal',label:'Renewal reminder',trigger:'Seven days before next subscription renewal'}
];
export function renderBillingTemplate(type,d){
 const g='Hi '+clean(d.name,'there').split(' ')[0]+',\n\n', service=clean(d.service,'Fenn Digital services'), subjectBase=' | Fenn Digital';
 const portal='\n\nView your invoices, payment details and billing account securely in Stripe:\n'+d.portal;
 const sign='\n\nIf you have any billing questions, simply reply to this email.\n\nKind regards,\nFenn Digital';
 let subject,body;
 switch(type){
 case 'invoice_request': subject='Invoice '+clean(d.reference)+' is ready'+subjectBase; body='Your invoice is ready.\n\nService: '+service+'\nAmount due: '+money(d.amount)+'\nInvoice: '+clean(d.reference)+(d.due?'\nDue date: '+date(d.due):'')+'\n\nView and pay your invoice securely:\n'+d.link;break;
 case 'subscription_checkout': subject='Set up your subscription'+subjectBase;body='Your subscription is ready to set up.\n\nService: '+service+'\nRecurring price: '+money(d.amount)+' / '+clean(d.cycle)+'\n\nReview the terms and complete setup securely in Stripe:\n'+d.link;break;
 case 'payment_receipt': subject='Payment received – thank you'+subjectBase;body='Thank you. Your payment has been recorded successfully.\n\nService: '+service+'\nAmount paid: '+money(d.amount)+'\nInvoice: '+clean(d.reference)+'\nPayment date: '+date(d.paid)+'\n\nView your paid invoice:\n'+d.link;break;
 case 'subscription_renewal':subject='Your subscription renews on '+date(d.due)+subjectBase;body='A friendly reminder that your subscription is due to renew in one week.\n\nService: '+service+'\nRenewal date: '+date(d.due)+'\nCurrent recurring price: '+money(d.amount)+' / '+clean(d.cycle)+'\n\nThe final charge may differ if taxes, discounts or other adjustments apply.';break;
 default:throw Error('Unknown billing template');
 }
 return {subject,body:g+body+portal+sign};
}
export function migrateBillingNotifications(db){
 db.exec(`CREATE TABLE IF NOT EXISTS billing_notice_jobs(
 key TEXT PRIMARY KEY, mode TEXT NOT NULL, account_id TEXT NOT NULL, type TEXT NOT NULL, provider_id TEXT NOT NULL, period_end INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, reason TEXT, contact_id TEXT, recipient TEXT, subject TEXT, body TEXT);
 CREATE INDEX IF NOT EXISTS billing_notice_ready ON billing_notice_jobs(state,next_at);
 CREATE TABLE IF NOT EXISTS billing_notice_handover(account_id TEXT PRIMARY KEY,delivery_from INTEGER NOT NULL CHECK(delivery_from>0),recorded_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS billing_notice_cutover(account_id TEXT PRIMARY KEY, start_at INTEGER NOT NULL CHECK(start_at>0), recorded_at INTEGER NOT NULL);`);
 migrateMarketingAutomation(db);
 const columns=new Set(db.prepare('PRAGMA table_info(billing_notice_jobs)').all().map(c=>c.name));
 for(const [name,type] of [['template_id','TEXT'],['template_version','INTEGER'],['condition_kind','TEXT'],['min_amount','INTEGER'],['automation_id','TEXT'],['automation_activation','INTEGER'],['source_at','INTEGER']])if(!columns.has(name))db.exec('ALTER TABLE billing_notice_jobs ADD COLUMN '+name+' '+type);
}
export function billingNoticeConfig(env=process.env){
 const secret=env.STRIPE_BILLING_NOTICES_LIVE_KEY||'',webhookSecret=env.STRIPE_BILLING_NOTICES_LIVE_WEBHOOK_SECRET||'';
 return {mode:'live',configured:/^(?:rk|sk)_live_[A-Za-z0-9]+$/.test(secret),secret,webhookSecret,webhookConfigured:webhookSecret.startsWith('whsec_'),
 accountId:env.STRIPE_BILLING_NOTICES_LIVE_ACCOUNT||'',portal:safeStripeLink(env.STRIPE_BILLING_NOTICES_LIVE_PORTAL,'portal'),
 deliveryTypes:(env.CRM_BILLING_DELIVERY_TYPES||'').split(',').map(v=>v.trim()).filter(Boolean),
 deliveryFrom:Number(env.CRM_BILLING_DELIVERY_FROM||0),portalLogin:env.CRM_BILLING_FAILURE_PORTAL_LOGIN==='1',
 enabled:env.CRM_BILLING_EMAIL==='1',mailbox:norm(env.CRM_BILLING_EMAIL_EXPECTED_MAILBOX),start:Number(env.CRM_BILLING_EMAIL_START||0)};
}
export function billingNotificationService(db,{config,live=billingNoticeConfig(),mail,requests={},customerPortal,now=()=>Date.now()}){
 const cfgs={test:{...config,mode:'test',portal:null},live};
 if(config.mode==='live')cfgs.test.configured=false;
 const transport=mode=>{const req=requests[mode]||stripeTransport(cfgs[mode]);return (method,path,...args)=>{if(method!=='GET')throw Error('Billing notifications have read-only Stripe access');return req(method,path,...args)}};
 let busy=false,lastScan=0,scanError=null;
 const account=async mode=>{const cfg=cfgs[mode];if(!cfg.configured)throw Error('Stripe access not configured');
 const a=await transport(mode)('GET','/account');if(!remoteId(a.id,'acct_')||(mode==='live'&&a.id!==cfg.accountId))throw Error('Stripe account not verified');return a.id};
 // Pin the approved epoch per account; later environment changes cannot move it.
 const configuredStart=Number.isSafeInteger(live.start)&&live.start>0&&live.start%1000===0;
 if(configuredStart&&remoteId(live.accountId,'acct_'))db.prepare('INSERT OR IGNORE INTO billing_notice_cutover VALUES(?,?,?)').run(live.accountId,live.start,now());
 const cutover=()=>remoteId(live.accountId,'acct_')?db.prepare('SELECT start_at FROM billing_notice_cutover WHERE account_id=?').get(live.accountId)?.start_at:null;
 const ready=()=>live.configured&&live.webhookConfigured&&!!live.portal&&remoteId(live.accountId,'acct_')&&configuredStart&&cutover()===live.start&&emailOk(live.mailbox)&&norm(mail.mailbox())===live.mailbox;
 const captureReady=()=>ready()&&live.start<=now();
 // Capture can begin before the previous sender hands over. Keep that queue
 // for audit, but never replay notices from the previous sender's interval.
 const allowedTypes=new Set(Array.isArray(live.deliveryTypes)?live.deliveryTypes:[]);
 const scopeValid=allowedTypes.size>0&&[...allowedTypes].every(id=>triggerDefinitions.some(t=>t.id===id));
 const validHandover=()=>scopeValid&&Number.isSafeInteger(live.deliveryFrom)&&live.deliveryFrom%1000===0&&live.deliveryFrom>=live.start&&configuredStart&&cutover()===live.start;
 const handover=()=>db.prepare('SELECT delivery_from FROM billing_notice_handover WHERE account_id=?').get(live.accountId)?.delivery_from;
 if(live.enabled&&ready()&&validHandover())db.prepare('INSERT OR IGNORE INTO billing_notice_handover VALUES(?,?,?)').run(live.accountId,live.deliveryFrom,now());
 const active=()=>live.enabled&&captureReady()&&validHandover()&&handover()===live.deliveryFrom&&now()>=live.deliveryFrom;
 function insert(mode,a,type,p,period=0,recordId=null,eventAt=now()){
  if(!['test','live'].includes(mode)||!remoteId(a,'acct_')||!triggerDefinitions.some(x=>x.id===type))return;
  if(mode==='live'&&(!captureReady()||a!==live.accountId||!Number.isSafeInteger(eventAt)||eventAt<cutover()))return;
  const selected=chooseTemplate(db,type,recordId);if(!selected||selected.activatedAt&&(!Number.isFinite(eventAt)||selected.activatedAt>eventAt))return;
  const t=now(),dedupType=type==='renewal_receipt'?'payment_receipt':type,k=[mode,a,dedupType,p,period].join('|');
  const result=db.prepare('INSERT OR IGNORE INTO billing_notice_jobs(key,mode,account_id,type,provider_id,period_end,created_at,next_at,template_id,template_version,condition_kind,min_amount,automation_id,automation_activation,source_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(k,mode,a,type,p,period,t,t+selected.delaySeconds*1000,selected.template.id,selected.template.version,selected.conditionKind,selected.minAmount,selected.automationId,selected.activation,eventAt);
  if(result.changes){
    const {state}=db.prepare('SELECT state FROM billing_notice_jobs WHERE key=?').get(k);
    audit(db,{key:k,type},state,'Verified trigger queued',t);
  }
 }
 function cancelReminders(mode,a,p,types,reason){
  const rows=db.prepare("SELECT * FROM billing_notice_jobs WHERE mode=? AND account_id=? AND provider_id=? AND state IN ('awaiting_event','pending','sending')").all(mode,a,p);
  for(const j of rows)if(types.includes(j.type))update(j,j.state==='sending'||j.body?'uncertain':'skipped',reason);
 }
 function captureStripeEvent(e,a){
  const mode=e.livemode?'live':'test',obj=e.data?.object,p=obj?.id;
  if(mode==='live'&&(!captureReady()||a!==live.accountId||!Number.isSafeInteger(e.created)||e.created*1000<cutover()))return;
  if(remoteId(p,'in_')){
   const record=db.prepare('SELECT id FROM stripe_billing_records WHERE mode=? AND account_id=? AND provider_id=?').get(mode,a,p);
   if(e.type==='invoice.finalized'){
    db.prepare('INSERT OR IGNORE INTO native_invoice_watch VALUES(?,?,?,?)').run(mode,a,p,now());
    insert(mode,a,'invoice_request',p,0,record?.id,e.created*1000);
   }
   if(e.type==='invoice.paid'){
    cancelReminders(mode,a,p,['invoice_request','invoice_due_7d','invoice_due_24h','invoice_overdue','payment_failed'],'Invoice paid; pending reminders cancelled');
    db.prepare('DELETE FROM native_invoice_watch WHERE mode=? AND account_id=? AND provider_id=?').run(mode,a,p);
    insert(mode,a,obj.billing_reason==='subscription_cycle'?'renewal_receipt':'payment_receipt',p,0,null,e.created*1000);
   }
   if(e.type==='invoice.payment_failed')insert(mode,a,'payment_failed',p,0,null,e.created*1000);
   if(['invoice.voided','invoice.marked_uncollectible','invoice.deleted'].includes(e.type)){
    cancelReminders(mode,a,p,['invoice_request','invoice_due_7d','invoice_due_24h','invoice_overdue','payment_failed'],'Invoice cancelled or no longer collectible');
    db.prepare('DELETE FROM native_invoice_watch WHERE mode=? AND account_id=? AND provider_id=?').run(mode,a,p);
   }
  }
  if(remoteId(p,'sub_')&&e.type==='customer.subscription.deleted'){
   cancelReminders(mode,a,p,['subscription_renewal'],'Subscription cancelled');
   insert(mode,a,'subscription_cancelled',p,0,null,e.created*1000);
  }
 }
 async function liveWebhook(raw,signature){
  const e=verifyStripeEvent(raw,signature,live.webhookSecret,now());
  if(!e.livemode)throw Error('Stripe mode mismatch');
  const a=await account('live');if(e.account&&e.account!==a)throw Error('Stripe account mismatch');
  if(!Number.isSafeInteger(e.created))throw Error('Event creation time unavailable');
  // A signed historical event is acknowledged without queueing; a new event is
  // retained while delivery is paused, provided the cutover configuration matches.
  if(cutover()&&e.created*1000<cutover())return {received:true};
  const relevant=remoteId(e.data?.object?.id,'in_')||remoteId(e.data?.object?.id,'sub_');
  if(relevant&&!captureReady())throw Error('Live intake not ready; retry after configuration');
  if(relevant)captureStripeEvent(e,a);
  return {received:true};
 }
 function captureAction(r,operation){
  if(!r?.provider_id||!r.account_id)return;
  if(r.mode==='live'&&(!captureReady()||!Number.isSafeInteger(r.updated_at)||r.updated_at<cutover()))return;
  if(operation==='finalize'&&r.status==='open'){if(r.mode!=='live'||captureReady())db.prepare('INSERT OR IGNORE INTO native_invoice_watch VALUES(?,?,?,?)').run(r.mode,r.account_id,r.provider_id,now());insert(r.mode,r.account_id,'invoice_request',r.provider_id,0,r.id,r.updated_at??now());}
  if(operation==='prepare'&&r.kind==='subscription'&&r.status==='checkout_pending')insert(r.mode,r.account_id,'subscription_checkout',r.provider_id,0,r.id,r.updated_at??now());
 }
 function knownSub(mode,a,id){
  const managed=db.prepare("SELECT contact_id,description,customer_id,kind FROM stripe_billing_records WHERE mode=? AND account_id=? AND subscription_id=? AND kind='subscription'").all(mode,a,id);
  const imported=mode==='live'?db.prepare("SELECT contact_id,product AS description,NULL AS customer_id,'subscription' AS kind FROM payment_subscriptions WHERE active_snapshot=1 AND provider='stripe' AND provider_id=? AND contact_id IS NOT NULL").all(id):[];
  const rows=[...managed,...imported];if(new Set(rows.map(x=>x.contact_id)).size!==1)return null;return rows[0]||null;
 }
 function knownRecord(j,p){return db.prepare('SELECT contact_id,description,customer_id,kind,sent_at,send_attempt FROM stripe_billing_records WHERE mode=? AND account_id=? AND provider_id=?').get(j.mode,j.account_id,p)}
 function contact(id){return db.prepare('SELECT id,name,email FROM contacts WHERE id=?').get(id)}
 async function linked(j,row,cid,invoiceEmail){
  if(!row||!remoteId(cid,'cus_')||(row.customer_id&&row.customer_id!==cid))return null;
  const c=contact(row.contact_id);if(!c||!emailOk(c.email))return null;
  const customer=await transport(j.mode)('GET','/customers/'+cid);
  if(customer.id!==cid||customer.deleted||norm(customer.email)!==norm(c.email)||(invoiceEmail!==undefined&&norm(invoiceEmail)!==norm(c.email)))return null;
  return c;
 }
 const recurring=s=>{
  const items=s.items?.data||[];if(items.length!==1||s.items.has_more)return null;
  const x=items[0],p=x.price,period=x.current_period_end||s.current_period_end;
  if(!p||p.currency!=='gbp'||p.recurring?.usage_type!=='licensed'||!Number.isSafeInteger(p.unit_amount)||!Number.isSafeInteger(x.quantity)||x.quantity<1||!Number.isSafeInteger(period)||!['day','week','month','year'].includes(p.recurring.interval)||!Number.isInteger(p.recurring.interval_count))return null;
  const n=p.recurring.interval_count;return {amount:p.unit_amount*x.quantity,period,cycle:n===1?p.recurring.interval:n+' '+p.recurring.interval+'s'};
 };
 const renewalDue=(s,period)=>s.status==='active'&&!s.cancel_at_period_end&&!s.cancel_at&&!s.pause_collection&&period>Math.floor(now()/1000)&&period-Math.floor(now()/1000)<=7*DAY&&period-Math.floor(now()/1000)>6*DAY;
 async function context(j){
  const req=transport(j.mode),portal=j.mode==='live'?live.portal:'https://billing.stripe.com/p/login/EXAMPLE_NOT_REAL';
  let x,row,c,details;
  if(['invoice_request','payment_receipt','renewal_receipt','invoice_due_7d','invoice_due_24h','invoice_overdue','payment_failed'].includes(j.type)){
   x=await req('GET','/invoices/'+j.provider_id);if(x.id!==j.provider_id||x.currency!=='gbp')return {skip:'Invalid invoice'};
   const sub=objId(x.parent?.subscription_details?.subscription||x.subscription);
   row=knownRecord(j,x.id)||(remoteId(sub,'sub_')?knownSub(j.mode,j.account_id,sub):null);
   // A first invoice can precede checkout session reconciliation; retry unmatched briefly.
   if(!row)return {wait:'No linked CRM billing record'};
   c=await linked(j,row,objId(x.customer),x.customer_email);if(!c)return {skip:'CRM and Stripe recipient do not match'};
   if(j.type==='invoice_request'&&(row.kind!=='invoice'||x.status!=='open'||x.collection_method!=='send_invoice'||row.sent_at||row.send_attempt))return {skip:'Invoice no longer payable or already sent'};
   const receipt=['payment_receipt','renewal_receipt'].includes(j.type);
   if(receipt&&(x.status!=='paid'||!Number.isSafeInteger(x.status_transitions?.paid_at)||x.amount_paid<=0))return {skip:'Payment not verified as paid'};
   if(receipt&&j.mode==='live'&&x.status_transitions.paid_at*1000<handover())return {skip:'Payment predates cutover'};
   if(j.type==='renewal_receipt'&&x.billing_reason!=='subscription_cycle')return {skip:'Renewal payment not verified'};
   const diff=x.due_date-Math.floor(now()/1000);
   if(['invoice_due_7d','invoice_due_24h','invoice_overdue'].includes(j.type)){
    if(x.status!=='open'||x.collection_method!=='send_invoice'||!Number.isSafeInteger(x.due_date)||x.due_date!==j.period_end)return {skip:'Invoice paid, cancelled or due date changed'};
    if(j.type==='invoice_due_7d'&&!(diff>DAY&&diff<=7*DAY)||j.type==='invoice_due_24h'&&!(diff>0&&diff<=DAY)||j.type==='invoice_overdue'&&!(diff<=0))return {skip:'Outside reminder window'};
   }
   if(j.type==='payment_failed'&&(x.status!=='open'||!Number.isInteger(x.attempt_count)||x.attempt_count<1))return {skip:'Payment failure no longer verified'};
   const link=safeStripeLink(x.hosted_invoice_url,'invoice'),amount=receipt?x.amount_paid:(x.amount_remaining??x.amount_due);
   if(!link||!Number.isSafeInteger(amount)||amount<=0)return {skip:'Verified invoice link or amount unavailable'};
   details={link,amount,reference:x.number||x.id,due:x.due_date,paid:x.status_transitions?.paid_at};
   if(j.type==='payment_failed'){
    if(j.mode==='test')details.portal='https://billing.stripe.com/p/session?secret=TEST_SYNTHETIC_ONLY';
    else if(live.portalLogin===true){
     const login=safeStripeLink(portal,'portal');
     if(!login)return {skip:'Stripe portal login unavailable'};
     details.portal=login;
    }
    else {if(!customerPortal)return {skip:'Customer-specific portal session not authorised'};
     const session=await customerPortal({customerId:objId(x.customer),accountId:j.account_id,mode:j.mode,requestId:uuid(j.key)});
     const url=safeCustomerPortalLink(session,objId(x.customer));if(!url)return {skip:'Customer-specific portal not verified'};
     details.portal=url;
    }
   }
  }else if(j.type==='subscription_checkout'){
   x=await req('GET','/checkout/sessions/'+j.provider_id);row=knownRecord(j,j.provider_id);
   if(!row)return {wait:'No linked checkout'};
   if(x.id!==j.provider_id||x.status!=='open'||x.mode!=='subscription'||x.expires_at<=now()/1000)return {skip:'Checkout no longer open'};
   c=await linked(j,row,objId(x.customer));const local=db.prepare('SELECT amount_minor,period FROM stripe_billing_records WHERE provider_id=? AND mode=? AND account_id=?').get(j.provider_id,j.mode,j.account_id);
   if(!c||!local||x.currency!=='gbp'||x.amount_subtotal!==local.amount_minor)return {skip:'Checkout recipient or amount mismatch'};
   const link=safeStripeLink(x.url,'checkout');if(!link)return {skip:'Checkout link unavailable'};
   details={link,amount:local.amount_minor,cycle:local.period};
  }else {
   x=await req('GET','/subscriptions/'+j.provider_id);row=knownSub(j.mode,j.account_id,j.provider_id);
   const r=recurring(x);
   if(x.id!==j.provider_id||!row||!r)return {skip:'Subscription not verified'};
   if(j.type==='subscription_cancelled'){if(x.status!=='canceled')return {skip:'Subscription cancellation not verified'};}
   else if(r.period!==j.period_end||!renewalDue(x,r.period))return {skip:'Subscription changed, ended or is outside reminder window'};
   c=await linked(j,row,objId(x.customer));if(!c)return {skip:'Subscription recipient does not match'};
   details={amount:r.amount,cycle:r.cycle,due:r.period};
  }
  const w=jobDefinition(db,j);
  if(!w)return {skip:'Workflow disabled'};
  const kind=row.kind||(j.type.startsWith('subscription_')||j.type==='renewal_receipt'?'subscription':'invoice');
  const cond=j.condition_kind||w.condition_kind,min=j.min_amount??w.min_amount;
  if(cond!=='any'&&cond!==kind||details.amount<min)return {skip:'Workflow condition not met'};
  const selected=j.template_id?templateVersion(db,j.template_id,j.template_version):chooseTemplate(db,j.type)?.template;
  if(!selected)return {skip:'Workflow template unavailable'};
  const data={name:c.name,service:row.description,portal,...details};
  const template=renderTemplate(selected,data);
  if(j.type==='payment_failed'&&!template.body.includes(data.portal))return {skip:'Failed payment template must include verified customer portal link'};
  if(j.type==='payment_failed'&&j.mode==='live'&&live.portalLogin===true&&!template.body.includes(data.link)){
   template.body+='\n\nView your outstanding invoice securely in Stripe:\n'+data.link;
  }
  return {contact:c,template,invoice:['invoice_request','invoice_due_7d','invoice_due_24h','invoice_overdue','payment_failed'].includes(j.type)?{link:details.link,customer:objId(x.customer),due:x.due_date,amount:x.amount_remaining??x.amount_due,status:x.status,collection:x.collection_method,attempts:x.attempt_count}:null};
 }
 function update(j,state,reason=null,delay=0){
  db.prepare('UPDATE billing_notice_jobs SET state=?,reason=?,next_at=?,attempts=attempts+1 WHERE key=?').run(state,reason,now()+delay,j.key);audit(db,j,state,reason,now());
 }
 async function deliver(j){
  try{
   // Never deliver a sandbox message, even if its customer email resembles a real one.
   if(j.mode==='live'&&!active())return;
   if(j.mode==='live'&&(!Number.isSafeInteger(j.source_at)||j.source_at<cutover()||j.created_at<cutover())){update(j,'held','Job predates cutover');return}
   if(j.mode==='live'&&!allowedTypes.has(j.type)){
    update(j,j.body||j.state==='sending'?'uncertain':'held','Outside approved billing delivery types');return
   }
   if(j.mode==='live'&&(j.source_at<handover()||j.created_at<handover())){
    update(j,j.body||j.state==='sending'?'uncertain':'held','Before approved sender handover');return
   }
   if(!jobDefinition(db,j)){update(j,j.body?'uncertain':'skipped','Automation paused, archived or superseded');return}
   if(await account(j.mode)!==j.account_id){update(j,'blocked','Stripe account changed');return}
   const d=await context(j);
   if(d.wait){update(j,j.attempts>=5?'skipped':'pending',d.wait,60000);return}
   if(d.skip){update(j,j.body?'uncertain':'skipped',d.skip);return}
   if(d.invoice){
    const x=await transport(j.mode)('GET','/invoices/'+j.provider_id);
    if(x.id!==j.provider_id||x.status!=='open'||safeStripeLink(x.hosted_invoice_url,'invoice')!==d.invoice.link||objId(x.customer)!==d.invoice.customer||norm(x.customer_email)!==norm(d.contact.email)||x.due_date!==d.invoice.due||(x.amount_remaining??x.amount_due)!==d.invoice.amount||x.collection_method!==d.invoice.collection||x.attempt_count!==d.invoice.attempts){update(j,j.body?'uncertain':'skipped','Invoice changed during pre-delivery verification');return}
   }
   const currentWorkflow=jobDefinition(db,j);
   if(!currentWorkflow){update(j,j.body?'uncertain':'skipped','Workflow disabled before delivery');return}
   if(j.mode==='test'){update(j,'simulated','Verified test event; no email sent');return}
   if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='contact_preferences'").get()&&!communicationAllowed(db,d.contact.id,'email','transactional',d.contact.email)){update(j,'skipped','Communication preference suppresses email');return}
   if(j.body&&(j.contact_id!==d.contact.id||norm(j.recipient)!==norm(d.contact.email)||j.subject!==d.template.subject||j.body!==d.template.body)){update(j,'uncertain','Customer or billing details changed after delivery was reserved');return}
   if(j.mode==='live'&&!active())return;
   // Persist exact text and recipient before the SMTP delivery reservation.
   db.prepare("UPDATE billing_notice_jobs SET state='sending',contact_id=?,recipient=?,subject=?,body=? WHERE key=?").run(d.contact.id,d.contact.email,d.template.subject,d.template.body,j.key);
   audit(db,j,'sending','Delivery reserved',now());
   await mail.send({requestId:uuid(j.key),sendId:j.key,contactId:d.contact.id,expectedRecipient:d.contact.email,expectedMailbox:live.mailbox,...d.template});
   update(j,'sent');
  }catch{update(j,j.attempts>=4?'uncertain':'pending','Delivery or verification failed; retry uses the same message ID',Math.min(3600000,60000*2**j.attempts))}
 }
 async function scan(mode){
  if(mode==='live'&&!captureReady()||!cfgs[mode].configured)return;
  const a=await account(mode),req=transport(mode);
  const invoices=db.prepare('SELECT * FROM native_invoice_watch WHERE mode=? AND account_id=?').all(mode,a);
  for(const w of invoices){
   if(mode==='live'&&w.created_at<live.start)continue;
   try{
    const x=await req('GET','/invoices/'+w.provider_id);
    if(x.id!==w.provider_id)continue;
    if(['paid','void','uncollectible'].includes(x.status)){cancelReminders(mode,a,w.provider_id,['invoice_request','invoice_due_7d','invoice_due_24h','invoice_overdue','payment_failed'],'Invoice no longer collectible');db.prepare('DELETE FROM native_invoice_watch WHERE mode=? AND account_id=? AND provider_id=?').run(mode,a,w.provider_id);continue}
    if(x.status!=='open'||x.collection_method!=='send_invoice'||!Number.isSafeInteger(x.due_date))continue;
    const diff=x.due_date-Math.floor(now()/1000);
    if(diff<=0)insert(mode,a,'invoice_overdue',x.id,x.due_date,null,x.due_date*1000);
    else if(diff<=DAY)insert(mode,a,'invoice_due_24h',x.id,x.due_date,null,(x.due_date-DAY)*1000);
    else if(diff<=7*DAY)insert(mode,a,'invoice_due_7d',x.id,x.due_date,null,(x.due_date-7*DAY)*1000);
   }catch{scanError='Some invoices could not be verified; will retry next scan'}
  }
  let rows=db.prepare("SELECT DISTINCT subscription_id AS id FROM stripe_billing_records WHERE mode=? AND account_id=? AND subscription_id IS NOT NULL").all(mode,a);
  if(mode==='live')rows.push(...db.prepare("SELECT DISTINCT provider_id AS id FROM payment_subscriptions WHERE active_snapshot=1 AND provider='stripe' AND contact_id IS NOT NULL").all());
  for(const id of new Set(rows.map(x=>x.id))){
   if(!remoteId(id,'sub_')||!knownSub(mode,a,id))continue;
   try{const s=await req('GET','/subscriptions/'+id),r=recurring(s);if(s.id===id&&r&&renewalDue(s,r.period))insert(mode,a,'subscription_renewal',id,r.period,null,(r.period-7*DAY)*1000)}catch{scanError='Some subscriptions could not be verified; will retry next scan'}
  }
 }
 async function tick(){
  if(busy)return;busy=true;try{
   if(now()-lastScan>3600000){lastScan=now();scanError=null;for(const mode of ['test','live'])try{await scan(mode)}catch{scanError='Subscription scan could not verify Stripe; will retry'}}
   const jobs=db.prepare("SELECT * FROM billing_notice_jobs WHERE state IN ('pending','sending') AND next_at<=? AND (mode<>'live' OR ?=1) ORDER BY created_at LIMIT 20").all(now(),active()?1:0);
   for(const j of jobs)await deliver(j);
  }finally{busy=false}
 }
 function status(){
  const sample={name:'Alex',service:'Website maintenance',amount:15000,cycle:'month',reference:'EXAMPLE-001',due:Math.floor(now()/1000)+7*DAY,paid:Math.floor(now()/1000),link:'[Secure Stripe payment link]',portal:'[Secure Stripe customer portal link]'};
  return {active:active(),deliveryTypes:scopeValid?[...allowedTypes]:[],deliveryFrom:handover()??null,deliveryFromMatches:validHandover()&&handover()===live.deliveryFrom,portalLogin:live.portalLogin===true,intakeReady:captureReady(),cutoverAt:cutover(),cutoverMatches:cutover()===live.start,testConnected:!!cfgs.test.configured,liveConfigured:live.configured,webhookConfigured:live.webhookConfigured,portalConfigured:!!live.portal,mailConnected:!!mail.mailbox(),mailboxMatches:!!live.mailbox&&norm(mail.mailbox())===live.mailbox,lastScan,scanError,counts:db.prepare('SELECT mode,state,count(*) AS count FROM billing_notice_jobs GROUP BY mode,state').all(),templates:triggerDefinitions.map(t=>{const selected=chooseTemplate(db,t.id);return {...t,...renderTemplate(selected?.template||t,sample)}}),workflows:workflows(db)};
 }
 return {captureStripeEvent,captureAction,liveWebhook,tick,status,active};
}
