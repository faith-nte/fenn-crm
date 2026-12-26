import {atomic} from './store.mjs';
import {communicationAllowed} from './communication-policy.mjs';
import {stripeTransport} from './stripe-billing.mjs';
import {auditMailbox} from './outbound-policy.mjs';

const day=86400000, minute=60000;
const local=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',hour:'2-digit',hourCycle:'h23'});
const hour=t=>Number(local.format(t));
const offset=t=>(hour(t)-new Date(t).getUTCHours()+24)%24;
export function nextCycle(time){
  const next=time+30*day;
  return next+(offset(time)-offset(next))*3600000;
}
function firstCycle(start){
  const t=nextCycle(start);
  if(hour(t)>=9 && hour(t)<19)return t;
  const date=new Date(t+offset(t)*3600000);
  if(hour(t)>=19)date.setUTCDate(date.getUTCDate()+1);
  const nine=date.setUTCHours(9,0,0,0);
  return nine-offset(nine)*3600000;
}

export function reminder(first,due){
  const month=new Intl.DateTimeFormat('en-GB',{month:'long',timeZone:'Europe/London'}).format(due);
  return {subject:`Your ${month} Webcare request`,body:`Hi ${first},

Your Webcare plan includes 30 minutes of website updates each month.

If you need a change this month, email info@fenn.digital with the page link and the changes you’d like.

We aim to complete your request within 48 hours or let you know when it will be ready.

If the work needs more than 30 minutes, we’ll check with you first. You can move the extra work to next month or agree to additional time at £30 per hour.

Thanks,
Faith`};
}

export function migrateWebcare(db){
  db.exec(`CREATE TABLE IF NOT EXISTS webcare_cycles(
    sub TEXT PRIMARY KEY, contact TEXT NOT NULL REFERENCES contacts(id), customer TEXT NOT NULL,
    due INTEGER NOT NULL, last_success INTEGER, state TEXT NOT NULL, attempts INTEGER DEFAULT 0,
    retry INTEGER DEFAULT 0);
    CREATE UNIQUE INDEX IF NOT EXISTS webcare_current ON webcare_cycles(contact) WHERE state!='stopped';
    CREATE TABLE IF NOT EXISTS webcare_history(
    id INTEGER PRIMARY KEY, sub TEXT, at INTEGER NOT NULL, due INTEGER, result TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS webcare_hold(id INTEGER PRIMARY KEY CHECK(id=1),through INTEGER);
    CREATE TABLE IF NOT EXISTS webcare_boundary(id INTEGER PRIMARY KEY CHECK(id=1),at INTEGER,account TEXT,product TEXT);`);
}

const norm=s=>String(s||'').trim().toLowerCase();
const validSub=s=>/^sub_[A-Za-z0-9]+$/.test(s);
function eligible(s,p){
  return s?.livemode===true && s.status==='active' && !s.cancel_at_period_end &&
    !s.cancel_at && !s.canceled_at && !s.ended_at && !s.pause_collection &&
    s.items?.has_more===false && s.items.data.length===1 &&
    s.items.data[0].price?.product===p && !!s.items.data[0].price.recurring;
}

// Opt in separately to the live read account without changing the mode of
// invoices, subscription writes, or billing actions.
export function webcareReader(billing,notices,env){
  if(env.CRM_WEBCARE_READER!=='billing-notices')return billing;
  if(!notices.configured||notices.mode!=='live'||!env.CRM_WEBCARE_ACCOUNT||
    notices.accountId!==env.CRM_WEBCARE_ACCOUNT)return {configured:false};
  return {configured:true,mode:'live',secret:notices.secret};
}

export function webcare(db,{env=process.env,config,mail,request=stripeTransport(config),now=Date.now}){
  migrateWebcare(db);
  const product=env.CRM_WEBCARE_PRODUCT, account=env.CRM_WEBCARE_ACCOUNT;
  const boundary=Date.parse(env.CRM_WEBCARE_HANDOVER);
  const staged=()=>env.CRM_WEBCARE_STAGE==='1' && config.configured && config.mode==='live' &&
    /^prod_[a-zA-Z0-9]+$/.test(product) && /^acct_[a-zA-Z0-9]+$/.test(account) &&
    Number.isSafeInteger(boundary);
  const enabled=()=>staged() && env.CRM_WEBCARE_EMAIL==='1' && env.CRM_WEBCARE_GHL_STOPPED==='1';
  const log=(s,result,due=null)=>db.prepare('INSERT INTO webcare_history(sub,at,due,result) VALUES(?,?,?,?)').run(s,now(),due,result);
  const read=sub=>db.prepare('SELECT * FROM webcare_cycles WHERE sub=?').get(sub);
  const get=(path,args)=>request('GET',path,args);
  let busy=false, scanAt=0;
  function state(r,result){
    db.prepare('UPDATE webcare_cycles SET state=? WHERE sub=?').run(result,r.sub);
    if(r.state!==result)log(r.sub,result,r.due);
  }
  function bind(){
    const previous=db.prepare('SELECT * FROM webcare_boundary').get();
    if(previous){
      if(previous.at!==boundary||previous.account!==account||previous.product!==product)
        throw Error('Webcare configuration changed');
    }else{
      if(now()>=boundary)throw Error('Stage Webcare before the handover');
      db.prepare('INSERT INTO webcare_boundary VALUES(1,?,?,?)').run(boundary,account,product);
    }
  }
  // External, subscription-specific service authorisation. Never infer it from a payment.
  function permitted(sub,c){
    let grants;
    try{grants=JSON.parse(env.CRM_WEBCARE_SERVICE_APPROVALS||'{}')}catch{return false}
    const grant=grants?.[sub];
    return grant?.contact===c.id && grant?.version==='service-v1' &&
      typeof grant.evidence==='string' && !!grant.evidence.trim() &&
      communicationAllowed(db,c.id,'email','webcare-service',c.email);
  }
  async function match(s){
    if(!/^cus_[a-zA-Z0-9]+$/.test(s.customer))return;
    const customer=await get('/customers/'+s.customer);
    if(customer.id!==s.customer||customer.deleted||!norm(customer.email))return;
    const hits=db.prepare(`SELECT c.id,c.email,c.name,d.first_name FROM contacts c LEFT JOIN contact_details d
      ON d.contact_id=c.id WHERE lower(trim(c.email))=?`).all(norm(customer.email));
    if(hits.length!==1)return;
    const [c]=hits;
    const links=db.prepare(`SELECT contact_id FROM stripe_billing_customers WHERE mode='live' AND account_id=? AND customer_id=?
      UNION SELECT contact_id FROM stripe_billing_records WHERE mode='live' AND account_id=? AND subscription_id=?
      UNION SELECT contact_id FROM payment_subscriptions WHERE provider='stripe' AND provider_id=? AND active_snapshot=1 AND contact_id IS NOT NULL`)
      .all(account,s.customer,account,s.id,s.id);
    if(links.some(l=>l.contact_id!==c.id))return;
    return c;
  }
  async function enrol(s){
    if(!validSub(s.id)||!eligible(s,product)||read(s.id))return;
    const c=await match(s);
    if(!c)return log(s.id,'review contact');
    const start=s.created*1000;
    if(!Number.isSafeInteger(start)||start<=0||start>now())return log(s.id,'review creation date');
    let due,last=null;
    if(start<boundary){
      const seed=JSON.parse(env.CRM_WEBCARE_SEEDS||'{}')[s.id];
      last=Date.parse(seed?.last);
      due=Date.parse(seed?.next);
      if(seed?.contact!==c.id||!Number.isSafeInteger(last)||last>=boundary||last>now()||
         !Number.isSafeInteger(due)||due<=boundary||due>last+31*day||hour(due)<9||hour(due)>=19)
        return log(s.id,'review missing or invalid schedule');
    }else due=firstCycle(start);
    atomic(db,()=>{
      const added=db.prepare("INSERT OR IGNORE INTO webcare_cycles(sub,contact,customer,due,last_success,state) VALUES(?,?,?,?,?,'scheduled')")
        .run(s.id,c.id,s.customer,due,last);
      log(s.id,added.changes?'scheduled':'review duplicate contact',due);
      if(added.changes && !permitted(s.id,c))
        log(s.id,'blocked by preferences',due);
    });
  }
  async function scan(){
    // A missing list entry is never sufficient evidence of cancellation.
    // Confirm against the exact subscription before freeing a contact.
    const present=new Set();
    let after;
    for(;;){
      const page=await get('/subscriptions',{status:'active',limit:100,starting_after:after});
      for(const s of page.data){
        if(eligible(s,product))present.add(s.id);
        await enrol(s);
      }
      if(!page.has_more)break;
      const next=page.data.at(-1)?.id;
      if(!validSub(next)||next===after)throw Error('Invalid Stripe page');
      after=next;
    }
    for(const r of db.prepare("SELECT * FROM webcare_cycles WHERE state IN ('scheduled','retry','SMTP blocked')").all()){
      if(present.has(r.sub))continue;
      const current=await get('/subscriptions/'+r.sub);
      if(current.id===r.sub && current.customer===r.customer && !eligible(current,product))state(r,'stopped');
    }
    scanAt=now()+15*minute;
  }
  function finish(r,result){
    let due=nextCycle(r.due);
    while(due<=now())due=nextCycle(due);
    atomic(db,()=>{
      db.prepare(`UPDATE webcare_cycles SET due=?,state='scheduled',attempts=0,retry=0,
        last_success=coalesce(?,last_success) WHERE sub=? AND due=?`)
        .run(due,result==='accepted'?now():null,r.sub,r.due);
      log(r.sub,result,r.due);
    });
  }
  async function run(r){
    const id='webcare:'+r.sub+':'+r.due;
    const reservation=()=>db.prepare('SELECT state FROM smtp_delivery WHERE request_id=?').get(id)?.state;
    if(r.state==='sending'){
      if(now()<r.retry)return;
      return reservation()==='accepted'?finish(r,'accepted'):state(r,'review interrupted submission');
    }
    const held=db.prepare('SELECT through FROM webcare_hold WHERE id=1').get();
    if(r.due<=held?.through||now()-r.due>30*minute)return finish(r,'skipped stale');
    const s=await get('/subscriptions/'+r.sub);
    if(s.id!==r.sub||s.customer!==r.customer)return state(r,'review identity');
    if(!eligible(s,product))return state(r,'stopped');
    const c=await match(s);
    if(!c||c.id!==r.contact)return state(r,'review contact');
    const latest=read(r.sub);
    if(latest.due!==r.due||latest.state!==r.state||latest.retry>now())return;
    if(!permitted(s.id,c))return finish(r,'suppressed');
    const sender=mail.status();
    if(!sender.ready||!sender.verified||!sender.testedAt||sender.bcc!==auditMailbox||!enabled())return state(r,'SMTP blocked');
    if(now()-r.due>30*minute||hour(now())<9||hour(now())>=19)return finish(r,'outside window');
    const claim=db.prepare(`UPDATE webcare_cycles SET state='sending',attempts=attempts+1,retry=?
      WHERE sub=? AND due=? AND state=? AND retry<=?`).run(now()+5*minute,r.sub,r.due,r.state,now());
    if(!claim.changes)return;
    log(r.sub,'submitting',r.due);
    try{
      const result=await mail.send({requestId:id,contactId:c.id,expectedRecipient:c.email,expectedMailbox:sender.sender,
        category:'webcare-service',...reminder(c.first_name||c.name.split(' ')[0],r.due)});
      if(!result?.accepted)return state(r,'review submission');
    }catch{
      if(reservation())return state(r,'review SMTP reservation');
      return state(r,r.attempts>=2?'review retry limit':'retry');
    }
    finish(r,'accepted');
  }
  async function tick(){
    if(busy||!staged())return;
    busy=true;
    try{
      atomic(db,bind);
      if(now()<boundary||!enabled()){
        db.prepare('INSERT INTO webcare_hold VALUES(1,?) ON CONFLICT(id) DO UPDATE SET through=max(through,excluded.through)').run(now());
        if(scanAt<=now()){
          if((await get('/account')).id!==account)throw Error('Wrong account');
          await scan();
        }
        return;
      }
      const due=db.prepare("SELECT * FROM webcare_cycles WHERE state IN ('scheduled','retry','SMTP blocked','sending') AND due<=? AND retry<=?").all(now(),now());
      if(!due.length&&scanAt>now())return;
      if((await get('/account')).id!==account)throw Error('Wrong account');
      for(const r of due){
        try{await run(r)}catch{log(r.sub,'verification unavailable',r.due)}
      }
      if(scanAt<=now())await scan();
    }finally{busy=false}
  }
  function history(){
    return {enabled:!!enabled()&&now()>=boundary,cycles:db.prepare('SELECT sub,due,last_success,state,attempts FROM webcare_cycles ORDER BY due').all(),
      events:db.prepare('SELECT * FROM webcare_history ORDER BY id DESC LIMIT 100').all()};
  }
  return {tick,history};
}
