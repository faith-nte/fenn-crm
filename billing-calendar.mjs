import {stripeTransport} from './stripe-billing.mjs';

const requireThat=(ok,message)=>{if(!ok)throw Error(message)};
const norm=s=>String(s||'').trim().toLowerCase();

export function billingCalendar(db,{billing,config,notices,allowed,enabled=false,chargeEnabled=false,
  request=stripeTransport(config),now=Date.now}){
  db.exec(`CREATE TABLE IF NOT EXISTS billing_calendar(
    id TEXT PRIMARY KEY REFERENCES stripe_billing_records(id),
    due INTEGER NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL,
    account TEXT NOT NULL, recipient TEXT NOT NULL, customer TEXT, method TEXT,
    authorised_at INTEGER, updated INTEGER NOT NULL, note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS calendar_due ON billing_calendar(state,due);`);
  const record=id=>db.prepare(`SELECT r.*,c.email,c.name FROM stripe_billing_records r
    JOIN contacts c ON c.id=r.contact_id WHERE r.id=?`).get(id);
  const get=id=>db.prepare('SELECT * FROM billing_calendar WHERE id=?').get(id);
  const list=()=>db.prepare(`SELECT j.id,j.due,j.state,j.revision,j.note,r.description,r.amount_minor,
    r.kind,r.period,r.days_due,r.mode,c.name,c.email FROM billing_calendar j
    JOIN stripe_billing_records r ON j.id=r.id JOIN contacts c ON c.id=r.contact_id
    WHERE j.state IN ('scheduled','processing','review') ORDER BY j.due`).all();
  function check(r){
    requireThat(enabled&&config.configured&&config.webhookConfigured&&r.mode===config.mode,'Scheduling unavailable for this Stripe mode');
    requireThat(r.mode==='live'||/@example\.(com|net|org)$/i.test(r.email),'Use a synthetic example.com address in test mode');
    requireThat(allowed(r.contact_id,r.email),'Contact preferences block billing');
    if(r.kind==='subscription')requireThat(chargeEnabled,'Scheduled card payments are disabled');
    else if(r.mode==='live')requireThat(notices.active()&&notices.status().deliveryTypes.includes('invoice_request'),'Invoice email delivery is paused');
  }
  async function verify(r){
    check(r);
    const account=(await request('GET','/account')).id;
    requireThat(/^acct_[A-Za-z0-9]+$/.test(account||''),'Invalid account');
    requireThat(r.mode!=='live'||account===notices.accountId,'Billing sender account mismatch');
    if(r.kind==='invoice'){
      return {account,customer:null,method:null};
    }
    const found=await request('GET','/customers',{email:r.email.trim(),limit:2});
    const c=found.data?.[0],method=c?.invoice_settings?.default_payment_method;
    requireThat(!found.has_more&&found.data?.length===1&&!c.deleted&&norm(c.email)===norm(r.email)
      &&/^cus_[A-Za-z0-9]+$/.test(c.id)&&/^pm_[A-Za-z0-9]+$/.test(method||''),'Verify a unique customer and default payment method in Stripe');
    const existing=await request('GET','/subscriptions',{customer:c.id,status:'all',limit:100});
    requireThat(Array.isArray(existing.data)&&!existing.has_more&&existing.data.every(s=>['canceled','incomplete_expired'].includes(s.status)),
      'Review existing Stripe subscriptions before scheduling');
    const schedules=await request('GET','/subscription_schedules',{customer:c.id,limit:100});
    requireThat(Array.isArray(schedules.data)&&!schedules.has_more&&schedules.data.every(s=>['released','completed','canceled'].includes(s.status)),
      'Review existing Stripe schedules');
    return {account,customer:c.id,method};
  }
  async function change({id,operation,due,revision,confirmation,authorised,email,terms}){
    const r=record(id),old=get(id);
    requireThat(r&&r.status==='local_draft'&&!r.provider_id&&!r.first_attempt,'Only untouched drafts can be scheduled');
    requireThat(confirmation===operation&&['schedule','now','cancel'].includes(operation),'Confirm the requested action');
    requireThat((old?.revision??0)===revision&&(!old||old.state==='scheduled'),'Schedule changed. Refresh Payments.');
    if(operation==='cancel'){
      requireThat(old,'Missing schedule');
      db.exec('BEGIN IMMEDIATE');
      try{
        requireThat(db.prepare("UPDATE billing_calendar SET state='cancelled',revision=revision+1,updated=? WHERE id=? AND state='scheduled' AND revision=?").run(now(),id,revision).changes,'Schedule changed');
        db.prepare("UPDATE stripe_billing_records SET status='cancelled',updated_at=? WHERE id=?").run(now(),id);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e}
      return {state:'cancelled'};
    }
    requireThat(norm(r.email)===norm(email),'Recipient changed');
    if(terms){
      requireThat(old&&r.kind==='invoice'&&operation==='schedule'&&typeof terms.description==='string'
        &&terms.description.trim().length>0&&terms.description.length<=200
        &&Number.isSafeInteger(terms.amountMinor)&&terms.amountMinor>=50&&terms.amountMinor<=99999999
        &&Number.isInteger(terms.daysDue)&&terms.daysDue>=1&&terms.daysDue<=90,'Invalid invoice terms');
      r.description=terms.description.trim();
      r.amount_minor=terms.amountMinor;
      r.days_due=terms.daysDue;
    }
    const instant=operation==='now';
    requireThat(!instant||r.kind==='invoice','Choose a subscription start date');
    requireThat(r.kind==='invoice'||authorised===true,'Confirm recurring payment authorisation');
    const {account,customer,method}=await verify(r);
    const at=now();
    if(instant)due=at;
    requireThat(Number.isSafeInteger(due)&&(instant||due>at)&&due<=at+5*365*86400000,'Choose a future time within five years');
    db.exec('BEGIN IMMEDIATE');
    try{
      const fresh=record(id);
      requireThat(fresh?.status==='local_draft'&&norm(fresh.email)===norm(email)&&(get(id)?.revision??0)===revision,'Draft changed. Refresh Payments.');
      requireThat(!old||get(id)?.state==='scheduled','Already processing');
      check(fresh);
      if(terms)db.prepare('UPDATE stripe_billing_records SET description=?,amount_minor=?,days_due=?,updated_at=? WHERE id=?')
        .run(r.description,r.amount_minor,r.days_due,at,id);
      const clash=db.prepare(`SELECT 1 FROM billing_calendar j JOIN stripe_billing_records b ON b.id=j.id
        WHERE j.id<>? AND b.mode=? AND j.recipient=? AND b.kind=? AND j.state!='cancelled'
        AND ((b.kind='subscription' AND j.state IN ('scheduled','processing','review')) OR
        (b.description=? AND b.amount_minor=? AND abs(j.due-?)<60000))`).get(id,r.mode,norm(email),r.kind,r.description,r.amount_minor,due);
      requireThat(!clash,'Potential duplicate billing event');
      db.prepare("INSERT OR REPLACE INTO billing_calendar VALUES(?,?,'scheduled',?,?,?,?,?,?,?,'')")
        .run(id,due,revision+1,account,norm(email),customer,method,customer?at:null,at);
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
    return {state:'scheduled',due};
  }
  function guard(j){
    const current=record(j.id),claim=get(j.id);
    requireThat(claim?.state==='processing'&&claim.revision===j.revision&&
      now()-claim.updated<900000&&now()-j.due<3600000,'Claim expired');
    check(current);
    requireThat(norm(current.email)===j.recipient,'Recipient changed');
  }
  async function start(r,j){
    const post=(path,body)=>request('POST',path,body,'calendar-'+j.account+'-'+r.id+path.replace('/','-'));
    const price=await post('/prices',{currency:'gbp',unit_amount:r.amount_minor,'recurring[interval]':r.period,'product_data[name]':r.description});
    requireThat(/^price_[A-Za-z0-9]+$/.test(price.id),'Invalid price');
    const verified=await verify(record(j.id));
    requireThat(verified.account===j.account&&verified.customer===j.customer&&verified.method===j.method,'Payment details changed');
    guard(j);
    const sub=await post('/subscriptions',{customer:j.customer,default_payment_method:j.method,
      'items[0][price]':price.id,off_session:true,payment_behavior:'error_if_incomplete',
      'metadata[fenn_billing_id]':r.id});
    requireThat(/^sub_[A-Za-z0-9]+$/.test(sub.id)&&sub.customer===j.customer&&sub.status==='active','Review subscription');
    db.prepare(`UPDATE stripe_billing_records SET status='active',provider_id=?,subscription_id=?,
      account_id=?,customer_id=?,updated_at=? WHERE id=?`).run(sub.id,sub.id,j.account,j.customer,now(),r.id);
  }
  async function tick(){
    if(!enabled)return;
    // An interrupted provider operation must be reconciled before any further charge.
    db.prepare("UPDATE billing_calendar SET state='review',note='Interrupted. Check Stripe.' WHERE state='processing' AND updated<?").run(now()-900000);
    for(const j of db.prepare("SELECT * FROM billing_calendar WHERE state='scheduled' AND due<=? ORDER BY due LIMIT 20").all(now())){
      if(!db.prepare("UPDATE billing_calendar SET state='processing',updated=? WHERE id=? AND revision=? AND state='scheduled'").run(now(),j.id,j.revision).changes)continue;
      let state='review',note='Check Stripe and delivery history before retrying.';
      try{
        const r=record(j.id);
        requireThat(r.status==='local_draft'&&now()-j.due<3600000&&norm(r.email)===j.recipient,'Stale');
        const v=await verify(r);
        requireThat(v.account===j.account&&v.customer===j.customer&&v.method===j.method,'Billing identity changed');
        guard(j);
        if(r.kind==='subscription'){
          requireThat(j.authorised_at,'Missing authorisation');
          await start(r,j);
          state='started';
        }else{
          const invoice=await billing.runScheduledInvoice(r.id,j.account,j.recipient,()=>guard(j));
          requireThat(invoice.status==='open','Review invoice');
          notices.captureAction(invoice,'finalize');
          state='finalised';
        }
        note='';
      }catch{/* Do not automatically repeat a possibly successful provider write. */}
      db.prepare("UPDATE billing_calendar SET state=?,note=?,updated=? WHERE id=? AND state='processing' AND revision=?").run(state,note,now(),j.id,j.revision);
    }
  }
  return {change,list,tick};
}
