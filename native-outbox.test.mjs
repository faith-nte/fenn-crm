import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { openStore, atomic } from './store.mjs';
import { migrateGrowth, createOpportunity, moveOpportunity } from './growth.mjs';
import { migrateBilling } from './stripe-billing.mjs';
import { migrateBillingNotifications, billingNotificationService } from './billing-notifications.mjs';
import { worker, enqueue, receiveWebhook, replay, migrateOutbox, eventHistory, deadLetters } from './native-outbox.mjs';
import { validateEvent } from './native-events.mjs';

function fixture(t) {
  const path=mkdtempSync(join(tmpdir(),'native-outbox-'));
  const db=openStore(path);
  t.after(()=>{ if(db.isOpen) db.close(); rmSync(path,{recursive:true,force:true}); });
  migrateGrowth(db);
  migrateBilling(db);
  migrateBillingNotifications(db);
  db.exec("INSERT INTO contacts VALUES('person',NULL,'Synthetic','qa@example.invalid','','[]',NULL)");
  migrateOutbox(db);
  migrateOutbox(db);
  return {db,path};
}
const event={eventId:'evtA',eventType:'contact.created',schemaVersion:1,createdAt:Date.now(),
  sourceModule:'contacts',recordId:'person',correlationId:'traceA',data:{}};
const one=(db,sql)=>db.prepare(sql).get();
const state=db=>one(db,'SELECT * FROM native_outbox');
const count=(db,table)=>one(db,'SELECT count(*) n FROM '+table).n;

test('exact contract rejects unapproved fields, sensitive data, invalid metadata and source mismatches', t=>{
  const {db}=fixture(t);
  for(const patch of [{eventId:''},{data:{email:'private@example.invalid'}},{createdAt:'today'},
    {correlationId:'bad value'},{schemaVersion:2},{eventType:'contact.exported'},
    {sourceModule:'billing'},{recordId:'sk_test_example'},{unexpected:true},{data:[]},
    {sourceModule:'pipeline',eventType:'opportunity.created',data:{stage:'unknown',version:1}}])
    assert.throws(()=>enqueue(db,{...event,...patch}));
  assert.equal(count(db,'native_outbox'),0);
  assert.equal(validateEvent(event),event);
});

test('signed, scoped intake binds exact bytes and rejects stale, unknown, tampered and conflicting events',t=>{
  const {db}=fixture(t);
  const cfg={key:randomBytes(32).toString('hex'),scope:'contacts'};
  const at=String(Date.now()),raw=Buffer.from(JSON.stringify(event));
  const sign=b=>createHmac('sha256',cfg.key).update(at+'.').update(b).digest('hex');
  const sig=sign(raw);
  assert.throws(()=>receiveWebhook(db,raw,sig,at,cfg,+at+300001));
  assert.throws(()=>receiveWebhook(db,raw,sig,at,{...cfg,scope:'bookings'}));
  assert.throws(()=>receiveWebhook(db,raw,sig,at,{}));
  assert.throws(()=>receiveWebhook(db,Buffer.concat([raw,Buffer.from(' ')]),sig,at,cfg));
  const bad=Buffer.from(JSON.stringify({...event,recordId:'absent'}));
  assert.throws(()=>receiveWebhook(db,bad,sign(bad),at,cfg));
  assert.equal(receiveWebhook(db,raw,sig,at,cfg).duplicate,false);
  assert.equal(receiveWebhook(db,raw,sig,at,cfg).duplicate,true);
  assert.throws(()=>enqueue(db,{...event,correlationId:'different'}));
  worker(db).drain();
  assert.equal(receiveWebhook(db,raw,sig,at,cfg).duplicate,true);
  worker(db).drain();
  assert.equal(count(db,'native_automation_audit'),1);
  assert.equal(count(db,'native_receipts'),1);
});

test('domain writes and events commit or roll back together, without backfill or personal data',t=>{
  const {db}=fixture(t);
  assert.equal(count(db,'native_outbox'),0);
  assert.throws(()=>atomic(db,()=>{
    db.exec("UPDATE contacts SET phone='555'"); assert.equal(count(db,'native_outbox'),1);
    throw Error('abort');
  }),/abort/);
  assert.equal(count(db,'native_outbox'),0);
  assert.equal(one(db,'SELECT phone FROM contacts').phone,'');
  db.exec(`INSERT INTO contacts VALUES('another',NULL,'Synthetic','qa@example.invalid','','[]',NULL);
    UPDATE contacts SET name='Changed' WHERE id='another';
    INSERT INTO bookings VALUES('b','person','Synthetic','qa@example.invalid','private',1,2,1,2,'pending','calendar',1);
    UPDATE bookings SET state='confirmed';
    INSERT INTO stripe_billing_records(id,contact_id,kind,mode,description,amount_minor,currency,status,created_at,updated_at)
    VALUES('i','person','invoice','test','private',100,'gbp','local_draft',1,1),
          ('s','person','subscription','test','private',100,'gbp','local_draft',1,1);
    UPDATE stripe_billing_records SET status='paid' WHERE id='i';
    UPDATE stripe_billing_records SET status='paid' WHERE id='i';
    UPDATE stripe_billing_records SET status='active' WHERE id='s';`);
  createOpportunity(db,{id:'opp',contactId:'person',title:'private'});
  moveOpportunity(db,{id:'opp',expectedVersion:1,stage:'qualified'});
  assert.equal(count(db,'growth_outbox'),2);
  assert.equal(one(db,'SELECT state FROM growth_outbox').state,'held');
  const rows=db.prepare('SELECT * FROM native_outbox ORDER BY rowid').all();
  assert.deepEqual(rows.map(r=>r.type),['contact.created','contact.updated','appointment.confirmed',
    'invoice.created','subscription.created','payment.succeeded','subscription.activated','opportunity.created','opportunity.stage_changed']);
  assert.doesNotMatch(JSON.stringify(rows),/private|Synthetic|example.invalid/);
  worker(db).drain();
  assert.equal(count(db,'native_receipts'),rows.length);
});

test('pending data survives producer exit and concurrent independent worker processes execute once',async t=>{
  const {db,path}=fixture(t);
  const run=`import {openStore} from './store.mjs';import {worker,enqueue} from './native-outbox.mjs';
    const db=openStore(process.argv[1]);`;
  const options={env:{PATH:process.env.PATH,HOME:path}};
  const producer=spawnSync(process.execPath,['--input-type=module','-e',run+'enqueue(db,'+JSON.stringify(event)+');db.close()',path],options);
  assert.equal(producer.status,0);
  assert.equal(state(db).status,'pending');
  db.close();
  const children=Array.from({length:4},()=>spawn(process.execPath,
    ['--input-type=module','-e',run+'worker(db).drain();db.close()',path],options));
  await Promise.all(children.map(async child=>{
    let diagnostic='';
    child.stderr.on('data',chunk=>{ diagnostic+=chunk });
    const [code]=await once(child,'close');
    assert.equal(code,0,diagnostic);
  }));
  const reopened=openStore(path);
  try{
    assert.equal(count(reopened,'native_automation_audit'),1);
    assert.equal(count(reopened,'native_receipts'),1);
    assert.equal(state(reopened).status,'completed');
  }finally{reopened.close()}
});

test('abandoned claims back off and an expired token cannot complete a reclaimed job',t=>{
  const {db}=fixture(t);
  enqueue(db,event);
  let time=100;
  const w=worker(db,{now:()=>time,leaseMs:10,baseMs:2});
  const first=w.claim();
  assert.equal(w.claim(),undefined);
  time=110;
  assert.equal(w.claim(),undefined);
  assert.equal(state(db).reason,'lease_expired');
  time=112;
  const second=w.claim();
  assert.equal(w.processClaim(first),false);
  assert.equal(w.processClaim(second),true);
  assert.equal(w.processClaim(second),false);
  assert.equal(count(db,'native_receipts'),1);
});

test('handler rollback, exponential delays, bounded attempts, redacted history and controlled replay',t=>{
  const {db}=fixture(t);
  enqueue(db,event);
  let time=100;
  assert.throws(()=>worker(db,{maxAttempts:0}));
  const w=worker(db,{now:()=>time,maxAttempts:3,baseMs:10,handle:tx=>{
    tx.exec("UPDATE contacts SET name='rollback'");
    throw Error('secret@example.invalid');
  }});
  w.drain();
  assert.equal(state(db).next_at,110);
  time=109; w.drain(); assert.equal(state(db).attempts,1);
  time=110; w.drain(); assert.equal(state(db).next_at,130);
  time=130; w.drain(); assert.equal(deadLetters(db).length,1);
  assert.equal(count(db,'native_receipts'),0);
  assert.equal(count(db,'native_outbox'),1);
  assert.equal(one(db,'SELECT name FROM contacts').name,'Synthetic');
  const request={eventId:event.eventId,expectedReplay:0,confirmation:'REPLAY'};
  assert.throws(()=>replay(db,{...request,confirmation:''}));
  replay(db,request,time);
  assert.throws(()=>replay(db,request));
  worker(db).drain();
  assert.throws(()=>replay(db,{...request,expectedReplay:1}));
  assert.equal(count(db,'native_automation_audit'),1);
  const history=eventHistory(db,event.eventId);
  assert.equal(history[0].correlation_id,event.correlationId);
  assert.equal(history[0].status,'completed');
  assert.equal(history.filter(r=>r.reason==='handler_failed').length,3);
  assert.doesNotMatch(JSON.stringify(history),/secret@example/);
});

test('native dispatch releases the existing pinned job once, preserving cancellation and duplicate protection',t=>{
  const {db}=fixture(t);
  const service=billingNotificationService(db,{config:{mode:'test',configured:false},gmail:{mailbox:()=>''}});
  const emit=type=>service.captureStripeEvent({type,created:Math.ceil(Date.now()/1000),livemode:false,
    data:{object:{id:'in_Example'}}},'acct_Example');
  emit('invoice.finalized'); emit('invoice.finalized');
  assert.equal(count(db,'billing_notice_jobs'),1);
  assert.equal(one(db,'SELECT state FROM billing_notice_jobs').state,'awaiting_event');
  emit('invoice.paid');
  assert.equal(one(db,"SELECT state FROM billing_notice_jobs WHERE type='invoice_request'").state,'skipped');
  worker(db,{maxAttempts:1,handle:()=>{throw Error('offline')}}).drain();
  for(const item of deadLetters(db))replay(db,{eventId:item.id,expectedReplay:0,confirmation:'REPLAY'});
  worker(db).drain();
  emit('invoice.paid'); worker(db).drain();
  assert.equal(count(db,'billing_notice_jobs'),2);
  assert.equal(count(db,'native_receipts'),2);
  assert.equal(one(db,"SELECT state FROM billing_notice_jobs WHERE type='invoice_request'").state,'skipped');
  assert.equal(one(db,"SELECT state FROM billing_notice_jobs WHERE type='payment_receipt'").state,'pending');
  assert.doesNotMatch(JSON.stringify(eventHistory(db)),/acct_Example|in_Example/);
});

test('registered synchronous native action runs once and persists with its receipt',t=>{
  const {db}=fixture(t);
  db.exec('CREATE TABLE synthetic_actions(id TEXT)');
  const handlers=new Map([['contact.created',(tx,e)=>{
    tx.prepare('INSERT INTO synthetic_actions VALUES(?)').run(e.eventId);
  }]]);
  enqueue(db,event);
  worker(db,{handlers}).drain();
  enqueue(db,event);
  worker(db,{handlers}).drain();
  assert.equal(count(db,'synthetic_actions'),1);
  assert.equal(count(db,'native_receipts'),1);
});

test('HTTP webhook, restart, owner history, dead-letter visibility and replay controls',async t=>{
  const {db,path}=fixture(t);
  enqueue(db,event);
  worker(db,{maxAttempts:1,handle:()=>{throw Error('offline')}}).drain();
  const {createServer}=await import('node:net');
  const probe=createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const origin='http://127.0.0.1:'+port;
  const key=randomBytes(32).toString('hex');
  const password=randomBytes(16).toString('hex');
  const owner={Authorization:'Basic '+Buffer.from('admin:'+password).toString('base64')};
  let child;
  async function stop(){
    if(child && child.exitCode===null && !child.signalCode){
      const done=once(child,'exit');
      child.kill('SIGTERM');
      await done;
    }
  }
  async function start(){
    child=spawn(process.execPath,['server.mjs'],{stdio:'ignore',env:{
      PATH:process.env.PATH,HOME:path,CRM_DEMO:'1',CRM_URL:origin,CRM_PORT:String(port),
      CRM_DATA_DIR:path,CRM_ADMIN_PASSWORD:password,CRM_EVENT_WEBHOOK_KEY:key,CRM_EVENT_WEBHOOK_SCOPE:'contacts'}});
    for(let i=0;i<60;i++){
      try {if((await fetch(origin+'/health')).ok)return;}catch{}
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.fail('Demo server failed to start');
  }
  try{
    await start();
    const url=origin+'/admin/api/automation/';
    for(const segment of ['events','dead-letters']){
      assert.equal((await fetch(url+segment)).status,401);
      const res=await fetch(url+segment,{headers:owner});
      assert.equal(res.status,200);
      const body=await res.text();
      assert.match(body,/handler_failed/);
      assert.doesNotMatch(body,/token|job_key|example.invalid/);
    }
    const post=headers=>fetch(url+'replay',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify({eventId:event.eventId,expectedReplay:0,confirmation:'REPLAY'})});
    assert.equal((await post({Origin:origin})).status,401);
    assert.equal((await post(owner)).status,403);
    assert.equal((await post({...owner,Origin:'https://untrusted.invalid'})).status,403);
    assert.equal((await post({...owner,Origin:origin})).status,202);
    assert.equal((await post({...owner,Origin:origin})).status,409);
    const body=JSON.stringify({...event,eventId:'signed'});
    const at=String(Date.now());
    const send=s=>fetch(origin+'/automation/webhook',{method:'POST',body,
      headers:{'x-event-signature':s,'x-event-timestamp':at,'Content-Type':'application/json'}});
    assert.equal((await send('invalid')).status,403);
    const sig=createHmac('sha256',key).update(at+'.'+body).digest('hex');
    assert.equal((await send(sig)).status,202);
    assert.equal((await send(sig)).status,200);
    await stop();
    enqueue(db,{...event,eventId:'restart'});
    await start();
    assert.equal(count(db,'native_receipts'),3);
    assert.equal(eventHistory(db,'restart')[0].status,'completed');
  }finally{await stop()}
});

test('malformed persisted version is quarantined and does not block later work',t=>{
  const {db}=fixture(t);
  enqueue(db,event);
  db.exec('UPDATE native_outbox SET version=2');
  enqueue(db,{...event,eventId:'next'});
  worker(db).drain();
  assert.equal(deadLetters(db)[0].reason,'invalid_schema');
  assert.equal(eventHistory(db,'next')[0].status,'completed');
  assert.throws(()=>replay(db,{eventId:event.eventId,confirmation:'REPLAY',expectedReplay:0}));
});

test('Automation history renders correlation and retry data, and replay requires confirmation',async t=>{
  const {db}=fixture(t);
  enqueue(db,event);
  worker(db,{maxAttempts:1,handle:()=>{throw Error('offline')}}).drain();
  const {readFileSync}=await import('node:fs');
  const {runInNewContext}=await import('node:vm');
  const source=readFileSync('public/admin.js','utf8');
  const node=(tag,text)=>({tag,text,children:[],append(...items){this.children.push(...items)}});
  const area=node('div');
  let approved=false;
  const api=async(path,body)=>{
    if(path==='automation/events')return eventHistory(db);
    if(path==='automation/dead-letters')return deadLetters(db);
    if(path==='automation/replay')return replay(db,body);
    throw Error(path);
  };
  await runInNewContext(source.slice(source.indexOf('async function eventView('),source.indexOf('async function historyView('))+
    '\neventView(area)',{area,marketingNode:node,api,confirm:()=>approved,historyView:async()=>{}});
  assert.match(JSON.stringify(area),/traceA/);
  assert.match(JSON.stringify(area),/Retries/);
  const button=area.children[0].children[1].children[0];
  await button.onclick();
  assert.equal(state(db).status,'failed');
  approved=true;
  await button.onclick();
  assert.equal(state(db).status,'pending');
});

test('worker waits for an existing database lock before journal setup',async t=>{
  const path=mkdtempSync(join(tmpdir(),'native-boot-'));
  const lock=new DatabaseSync(join(path,'crm.sqlite'));
  t.after(()=>{lock.close();rmSync(path,{recursive:true,force:true})});
  lock.exec('BEGIN EXCLUSIVE');
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {openStore} from './store.mjs';
    process.stdout.write('ready');
    openStore(process.argv[1]).close();
  `,path],{env:{PATH:process.env.PATH,HOME:path}});
  let diagnostic='';
  child.stderr.on('data',chunk=>{diagnostic+=chunk});
  const done=once(child,'close');
  child.stdout.once('data',()=>setTimeout(()=>lock.exec('ROLLBACK'),200));
  const [code]=await done;
  assert.equal(code,0,diagnostic);
});
