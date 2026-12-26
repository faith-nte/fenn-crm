import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
const fail=(m)=>{throw new Error(m)};
const text=(v,n)=>{if(typeof v!=='string'||!v.trim()||v.trim().length>n)fail('Invalid text');return v.trim()};
const id=(v)=>{if(typeof v!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(v))fail('Invalid identifier');return v};
const hash=(v)=>createHash('sha256').update(v).digest('hex');
const key=(...v)=>'fenn-billing-'+hash(v.join('|'));
const modes=['test','live'];
const intervals=['week','month','year'];
const identifiers={customer:/^cus_[A-Za-z0-9]+$/,invoice:/^in_[A-Za-z0-9]+$/,session:/^cs_(test|live)_[A-Za-z0-9]+$/,subscription:/^sub_[A-Za-z0-9]+$/};
function remoteId(v,type){if(typeof v!=='string'||!identifiers[type].test(v))fail('Invalid Stripe response');return v}
function safeLink(v,hosts){if(!v)return null;try{const u=new URL(v);return u.protocol==='https:'&&hosts.includes(u.hostname)&&!u.username&&!u.password?u.href:null}catch{return null}}
export function migrateBilling(db){
 db.exec(`CREATE TABLE IF NOT EXISTS stripe_billing_migrations(version INTEGER PRIMARY KEY,applied_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS stripe_billing_customers(mode TEXT NOT NULL,account_id TEXT NOT NULL,contact_id TEXT NOT NULL REFERENCES contacts(id),customer_id TEXT NOT NULL,PRIMARY KEY(mode,account_id,contact_id),UNIQUE(mode,account_id,customer_id));
 CREATE TABLE IF NOT EXISTS stripe_billing_records(id TEXT PRIMARY KEY,contact_id TEXT NOT NULL REFERENCES contacts(id),kind TEXT NOT NULL CHECK(kind IN ('invoice','subscription')),mode TEXT NOT NULL CHECK(mode IN ('test','live')),description TEXT NOT NULL,amount_minor INTEGER NOT NULL CHECK(amount_minor>0),currency TEXT NOT NULL CHECK(currency='gbp'),period TEXT,days_due INTEGER,status TEXT NOT NULL,account_id TEXT,customer_id TEXT,provider_id TEXT,subscription_id TEXT,item_id TEXT,hosted_url TEXT,invoice_pdf TEXT,first_attempt INTEGER,send_attempt INTEGER,sent_at INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
 CREATE UNIQUE INDEX IF NOT EXISTS stripe_billing_provider ON stripe_billing_records(mode,account_id,provider_id) WHERE provider_id IS NOT NULL;
 CREATE TABLE IF NOT EXISTS stripe_billing_events(mode TEXT NOT NULL,account_id TEXT NOT NULL,event_id TEXT NOT NULL,received_at INTEGER NOT NULL,PRIMARY KEY(mode,account_id,event_id));
 INSERT OR IGNORE INTO stripe_billing_migrations VALUES(1,unixepoch()*1000);`);
}
export function stripeConfig(env=process.env){
 const secret=env.STRIPE_SECRET_KEY||'',mode=env.STRIPE_BILLING_MODE||'test';
 const configured=modes.includes(mode)&&new RegExp('^(sk|rk)_'+mode+'_[A-Za-z0-9]+$').test(secret)&&(mode!=='live'||env.STRIPE_ENABLE_LIVE==='1');
 return {mode:modes.includes(mode)?mode:'test',configured,webhookConfigured:configured&&typeof env.STRIPE_WEBHOOK_SECRET==='string'&&env.STRIPE_WEBHOOK_SECRET.startsWith('whsec_'),secret:configured?secret:'',webhookSecret:env.STRIPE_WEBHOOK_SECRET||''};
}
export function stripeTransport(config,fetcher=fetch){
 return async(method,path,fields={},idem)=>{
  if(!config.configured)fail('Stripe is not connected');
  if(!/^\/[a-z_]+(?:\/[A-Za-z0-9_]+){0,2}$/.test(path))fail('Invalid Stripe route');
  const data=new URLSearchParams();for(const [k,v] of Object.entries(fields)){if(v!==null&&v!==undefined)data.set(k,String(v))}
  const url='https://api.stripe.com/v1'+path+(method==='GET'&&data.size?'?'+data.toString():'');
  const headers={Authorization:'Bearer '+config.secret,'Stripe-Version':'2026-12-16.endive'};
  if(method==='POST'){headers['Content-Type']='application/x-www-form-urlencoded';if(!idem)fail('Idempotency key required');headers['Idempotency-Key']=idem}
  let response;try{response=await fetcher(url,{method,headers,body:method==='POST'?data:undefined,signal:AbortSignal.timeout(15000),redirect:'error'})}catch{fail('Stripe connection failed. Retry the same record.')}
  if(!response.ok)fail('Stripe rejected the request ('+response.status+'). Check connection, permissions and billing details.');
  let result;try{result=await response.json()}catch{fail('Invalid Stripe response')}
  if(result.livemode!==undefined&&result.livemode!==(config.mode==='live'))fail('Stripe mode mismatch');
  return result;
 }
}
function row(db,idValue){const r=db.prepare('SELECT * FROM stripe_billing_records WHERE id=?').get(id(idValue));if(!r)fail('Billing record not found');return r}
function patch(db,idValue,fields){const allowed=['status','account_id','customer_id','provider_id','subscription_id','item_id','hosted_url','invoice_pdf','first_attempt','send_attempt','sent_at'];for(const k of Object.keys(fields))if(!allowed.includes(k))fail('Invalid update');db.prepare('UPDATE stripe_billing_records SET '+Object.keys(fields).map(k=>k+'=?').join(',')+',updated_at=? WHERE id=?').run(...Object.values(fields),Date.now(),idValue);return row(db,idValue)}
function contact(db,cid){const c=db.prepare('SELECT id,name,email FROM contacts WHERE id=?').get(id(cid));if(!c)fail('Contact not found');if(typeof c.email!=='string'||!/^\S+@\S+\.\S+$/.test(c.email.trim()))fail('Contact must have a valid email');return c}
export function draftBilling(db,input,mode='test'){
 const recordId=id(input.id),contactId=id(input.contactId),description=text(input.description,200),kind=input.kind,amount=input.amountMinor;
 if(!['invoice','subscription'].includes(kind)||!modes.includes(mode)||!Number.isSafeInteger(amount)||amount<50||amount>99999999)fail('Invalid billing amount or type');
 const period=kind==='subscription'?input.period:null;const days=kind==='invoice'?input.daysDue:null;
 if(kind==='subscription'&&!intervals.includes(period))fail('Invalid billing interval');
 if(kind==='invoice'&&(!Number.isInteger(days)||days<1||days>90))fail('Invalid due period');
 contact(db,contactId);
 const existing=db.prepare('SELECT * FROM stripe_billing_records WHERE id=?').get(recordId);
 if(existing){if(existing.contact_id!==contactId||existing.kind!==kind||existing.description!==description||existing.amount_minor!==amount||existing.period!==period||existing.days_due!==days||existing.mode!==mode)fail('Draft ID conflict');return existing}
 const t=Date.now();db.prepare("INSERT INTO stripe_billing_records(id,contact_id,kind,mode,description,amount_minor,currency,period,days_due,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'gbp',?,?,'local_draft',?,?)").run(recordId,contactId,kind,mode,description,amount,period,days,t,t);return row(db,recordId)
}
export function listBilling(db){return db.prepare('SELECT r.*,c.name AS contact_name,c.email AS contact_email FROM stripe_billing_records r JOIN contacts c ON c.id=r.contact_id ORDER BY r.created_at DESC LIMIT 300').all()}
export function verifyStripeEvent(raw,signature,secret,at=Date.now()){
 if(typeof signature!=='string'||typeof secret!=='string'||!secret.startsWith('whsec_'))fail('Invalid signature');
 const parts=signature.split(',').map(p=>p.split('='));const timestamp=parts.find(p=>p[0]==='t')?.[1];const v=Number(timestamp);
 if(!/^\d+$/.test(timestamp||'')||!Number.isSafeInteger(v)||Math.abs(at-v*1000)>300000)fail('Invalid signature timestamp');
 const expected=createHmac('sha256',secret).update(timestamp+'.').update(raw).digest();
 if(!parts.some(p=>p[0]==='v1'&&/^[0-9a-f]{64}$/.test(p[1]||'')&&timingSafeEqual(expected,Buffer.from(p[1],'hex'))))fail('Invalid signature');
 let event;try{event=JSON.parse(raw.toString('utf8'))}catch{fail('Invalid event')}
 if(!event||typeof event.id!=='string'||!/^evt_[A-Za-z0-9]+$/.test(event.id)||typeof event.type!=='string'||typeof event.livemode!=='boolean')fail('Invalid event');
 return event;
}
export function billingService(db,{config=stripeConfig(),request=stripeTransport(config),origin='https://work.fenn.digital',onSubscriptionEvent=async()=>{},onStripeEvent=()=>{}}={}){
 const locks=new Set();
 async function account(){const a=await request('GET','/account');if(!/^acct_[A-Za-z0-9]+$/.test(a.id||''))fail('Stripe account not verified');return a.id}
 async function connected(){if(!config.configured)return {connected:false,mode:config.mode,webhookConfigured:false};try{return {connected:true,mode:config.mode,webhookConfigured:config.webhookConfigured,accountId:await account()}}catch{return {connected:false,mode:config.mode,webhookConfigured:config.webhookConfigured}}}
 async function mappedCustomer(c,accountId){
  const stored=db.prepare('SELECT customer_id FROM stripe_billing_customers WHERE mode=? AND account_id=? AND contact_id=?').get(config.mode,accountId,c.id);if(stored){const cid=remoteId(stored.customer_id,'customer'),remote=await request('GET','/customers/'+cid);if(remote.deleted||remote.email?.trim().toLowerCase()!==c.email.trim().toLowerCase())fail('Stripe customer email differs from CRM; review the customer in Stripe.');return cid;}
  const found=await request('GET','/customers',{email:c.email.trim(),limit:3});
  const candidates=(found.data||[]).filter(x=>!x.deleted&&x.email?.trim().toLowerCase()===c.email.trim().toLowerCase());
  if(candidates.length>1||found.has_more)fail('Multiple Stripe customers match this email; review in Stripe before connecting.');
  const result=candidates[0]||await request('POST','/customers',{name:c.name,email:c.email.trim(),'metadata[fenn_contact_ref]':hash(c.id)},key(config.mode,accountId,'customer',c.id));
  const cid=remoteId(result.id,'customer');
  db.prepare('INSERT INTO stripe_billing_customers VALUES(?,?,?,?)').run(config.mode,accountId,c.id,cid);return cid;
 }
 async function sync(r){
  if(!r.provider_id)return r;
  if(r.kind==='invoice'){
   const p=await request('GET','/invoices/'+remoteId(r.provider_id,'invoice'));
   const states=['draft','open','paid','void','uncollectible'];if(!states.includes(p.status))fail('Unknown Stripe invoice status');
   return patch(db,r.id,{status:p.status==='draft'?(r.item_id?'stripe_draft':'preparing_invoice'):p.status,hosted_url:safeLink(p.hosted_invoice_url,['invoice.stripe.com','pay.stripe.com']),invoice_pdf:safeLink(p.invoice_pdf,['invoice.stripe.com','pay.stripe.com'])});
  }
  if(r.subscription_id&&r.provider_id===r.subscription_id){
   const sub=await request('GET','/subscriptions/'+remoteId(r.subscription_id,'subscription'));
   return patch(db,r.id,{status:text(sub.status,40)});
  }
  const p=await request('GET','/checkout/sessions/'+remoteId(r.provider_id,'session'));
  const sub=typeof p.subscription==='string'?p.subscription:p.subscription?.id;
  if(sub){const subId=remoteId(sub,'subscription'),s=await request('GET','/subscriptions/'+subId);return patch(db,r.id,{subscription_id:subId,status:text(s.status,40),hosted_url:null})}
  return patch(db,r.id,{status:p.status==='expired'?'checkout_expired':'checkout_pending',hosted_url:safeLink(p.url,['checkout.stripe.com'])});
 }
 async function action(recordId,operation,confirmation,schedule){
  if(!['prepare','finalize','refresh'].includes(operation))fail('Invalid action');
  if(operation!=='refresh'&&confirmation!==operation)fail('Explicit billing confirmation required');
  if(!config.configured)fail('Connect Stripe before performing this action');
  if(locks.has(recordId))fail('Billing operation already in progress');locks.add(recordId);
  try{
   let r=row(db,recordId);if(r.mode!==config.mode)fail('Record belongs to a different Stripe mode');
   const a=await account();if(r.account_id&&r.account_id!==a)fail('Record belongs to a different Stripe account');
   r=row(db,recordId); // Re-read after awaiting Stripe. A schedule may have been cancelled.
   if(r.status==='cancelled')fail('Cancelled schedule');
   if(operation==='refresh')return sync(r);
   if(schedule){
    schedule.check();
    if(a!==schedule.account||contact(db,r.contact_id).email.trim().toLowerCase()!==schedule.email)fail('Billing identity changed');
   }else if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='billing_calendar'").get()&&
     db.prepare("SELECT 1 FROM billing_calendar WHERE id=? AND state NOT IN ('started','finalised')").get(r.id))fail('This record is controlled by the billing calendar');
   if(operation==='prepare'){
    if(r.provider_id&&(r.kind==='subscription'||r.item_id))return r;
    if(r.first_attempt&&Date.now()-r.first_attempt>20*3600000)fail('Creation retry window expired; check Stripe manually before retrying');
    if(!r.first_attempt)r=patch(db,r.id,{first_attempt:Date.now(),account_id:a,status:'preparing'});
    if(!r.customer_id)r=patch(db,r.id,{customer_id:await mappedCustomer(contact(db,r.contact_id),a)});
    else {const c=contact(db,r.contact_id),remote=await request('GET','/customers/'+remoteId(r.customer_id,'customer'));if(remote.deleted||remote.email?.trim().toLowerCase()!==c.email.trim().toLowerCase())fail('Stripe customer email differs from CRM; review the customer in Stripe.');}
    if(r.kind==='invoice'){
     schedule?.check();
     if(!r.provider_id){const p=await request('POST','/invoices',{customer:r.customer_id,collection_method:'send_invoice',days_until_due:r.days_due,auto_advance:false,pending_invoice_items_behavior:'exclude',description:r.description,'metadata[fenn_billing_id]':r.id},key(a,r.mode,r.id,'invoice'));r=patch(db,r.id,{provider_id:remoteId(p.id,'invoice'),status:'preparing_invoice'});}
     schedule?.check();
     if(!r.item_id){const p=await request('POST','/invoiceitems',{customer:r.customer_id,invoice:r.provider_id,amount:r.amount_minor,currency:'gbp',description:r.description},key(a,r.mode,r.id,'item'));if(!/^ii_[A-Za-z0-9]+$/.test(p.id||''))fail('Invalid invoice item response');r=patch(db,r.id,{item_id:p.id,status:'stripe_draft'});}
     return r;
    }
    if(!r.provider_id){const p=await request('POST','/checkout/sessions',{customer:r.customer_id,mode:'subscription','line_items[0][price_data][currency]':'gbp','line_items[0][price_data][product_data][name]':r.description,'line_items[0][price_data][unit_amount]':r.amount_minor,'line_items[0][price_data][recurring][interval]':r.period,'line_items[0][quantity]':1,success_url:origin+'/billing-return?result=success',cancel_url:origin+'/billing-return?result=cancelled','subscription_data[metadata][fenn_billing_id]':r.id,'metadata[fenn_billing_id]':r.id},key(a,r.mode,r.id,'checkout'));return patch(db,r.id,{provider_id:remoteId(p.id,'session'),status:'checkout_pending',hosted_url:safeLink(p.url,['checkout.stripe.com'])});}
    return sync(r);
   }
   if(r.kind!=='invoice'||!r.provider_id||!r.item_id)fail('Create the Stripe invoice draft first');
   const c=contact(db,r.contact_id),remote=await request('GET','/customers/'+remoteId(r.customer_id,'customer'));if(remote.deleted||remote.email?.trim().toLowerCase()!==c.email.trim().toLowerCase())fail('Stripe customer email differs from CRM; review the customer in Stripe.');
   if(operation==='finalize'){
    if(r.status==='open'||r.status==='paid')return r;if(r.status!=='stripe_draft')fail('Only a Stripe draft can be finalised');
    schedule?.check();
    await request('POST','/invoices/'+remoteId(r.provider_id,'invoice')+'/finalize',{auto_advance:false},key(a,r.mode,r.id,'finalize'));return sync(r);
   }
  }finally{locks.delete(recordId)}
 }
 async function webhook(raw,signature){
  if(!config.webhookConfigured)fail('Webhook not configured');
  const e=verifyStripeEvent(raw,signature,config.webhookSecret);if(e.livemode!==(config.mode==='live'))fail('Stripe mode mismatch');
  const a=await account();if(e.account&&e.account!==a)fail('Account mismatch');
  if(db.prepare('SELECT 1 FROM stripe_billing_events WHERE mode=? AND account_id=? AND event_id=?').get(config.mode,a,e.id))return {received:true,duplicate:true};
  const obj=e.data?.object;let r=null;
  if(e.type.startsWith('invoice.')&&typeof obj?.id==='string')r=db.prepare("SELECT * FROM stripe_billing_records WHERE mode=? AND account_id=? AND kind='invoice' AND provider_id=?").get(config.mode,a,obj.id);
  if(e.type.startsWith('checkout.session.')&&typeof obj?.id==='string')r=db.prepare("SELECT * FROM stripe_billing_records WHERE mode=? AND account_id=? AND kind='subscription' AND provider_id=?").get(config.mode,a,obj.id);
  if(e.type.startsWith('customer.subscription.')&&typeof obj?.id==='string')r=db.prepare("SELECT * FROM stripe_billing_records WHERE mode=? AND account_id=? AND subscription_id=?").get(config.mode,a,obj.id);
  if(r){if(locks.has(r.id))fail('Billing record busy; retry');locks.add(r.id);try{await sync(r)}finally{locks.delete(r.id)}}
  if(e.type.startsWith('customer.subscription.')&&typeof obj?.id==='string')await onSubscriptionEvent(obj.id,a);
  onStripeEvent(e,a);
  db.prepare('INSERT OR IGNORE INTO stripe_billing_events VALUES(?,?,?,?)').run(config.mode,a,e.id,Date.now());return {received:true,duplicate:false};
 }
 async function runScheduledInvoice(id,account,email,check){
  const schedule={account,email,check};
  await action(id,'prepare','prepare',schedule);
  return action(id,'finalize','finalize',schedule);
 }
 return {runScheduledInvoice,status:connected,list:()=>listBilling(db),draft:input=>draftBilling(db,input,config.mode),action,webhook};
}
