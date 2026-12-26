import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {webcare,nextCycle} from './webcare.mjs';
import {smtpService} from './smtp.mjs';
import {migratePreferences,setPreferences} from './communication-policy.mjs';

const boundary=Date.parse('2027-01-01T12:00:00Z'),due=Date.parse('2027-01-02T09:00:00Z');
const sub={id:'sub_A',customer:'cus_A',livemode:true,created:boundary/1000-5000000,status:'active',
  items:{has_more:false,data:[{price:{product:'prod_Care',recurring:{interval:'month'}}}]}};
async function setup(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'webcare-')),path=join(dir,'test.sqlite');
  let db=new DatabaseSync(path),clock=boundary-60000,worker;
  t.after(()=>{db.close();rmSync(dir,{recursive:true})});
  db.exec(`CREATE TABLE gmail_delivery(request_id TEXT);
    CREATE TABLE contacts(id TEXT PRIMARY KEY,email,archive,phone,name);
    INSERT INTO contacts VALUES('owner','owner@example.invalid',null,'','Owner'),('a','a@example.invalid',null,'','Alex Test');
    CREATE TABLE contact_details(contact_id,first_name,archived_at);
    CREATE TABLE stripe_billing_customers(contact_id,mode,account_id,customer_id);
    CREATE TABLE stripe_billing_records(contact_id,mode,account_id,subscription_id);
    CREATE TABLE payment_subscriptions(contact_id,provider,provider_id,active_snapshot);
    CREATE TABLE marketing_permissions(contact_id,permitted,recorded_at);
    INSERT INTO marketing_permissions VALUES('a',1,1);`);
  migratePreferences(db);
  const env={CRM_WEBCARE_SERVICE_APPROVALS:JSON.stringify({sub_A:{contact:'a',version:'service-v1',evidence:'synthetic'}}),CRM_WEBCARE_STAGE:'1',CRM_WEBCARE_PRODUCT:'prod_Care',CRM_WEBCARE_ACCOUNT:'acct_A',CRM_WEBCARE_EMAIL:'1',
    CRM_WEBCARE_GHL_STOPPED:'1',CRM_WEBCARE_HANDOVER:new Date(boundary).toISOString(),
    CRM_WEBCARE_SEEDS:JSON.stringify({sub_A:{contact:'a',last:'2026-12-03T09:02:08Z',next:new Date(due).toISOString()}}),
    CRM_SMTP_KEY:randomBytes(32).toString('base64'),CRM_SMTP_ENABLED:'1',CRM_SMTP_TEST:'1',
    CRM_SMTP_HOSTS:'relay.example.invalid',CRM_SMTP_OWNER:'owner@example.invalid'};
  const calls=[],s=structuredClone(sub);
  const mock={verify:async()=>true,async sendMail(m){
    calls.push(m);if(mock.error)throw mock.error;return {accepted:m.envelope.to};
  }};
  if(options.future)s.created=boundary/1000;
  if(options.missing)delete env.CRM_WEBCARE_SEEDS;
  if(options.paused)env.CRM_WEBCARE_EMAIL='0';
  const request=async(method,path)=>{
    assert.equal(method,'GET');
    if(path==='/account')return {id:'acct_A'};
    if(path==='/subscriptions')return {data:[s,s],has_more:false};
    if(path==='/subscriptions/sub_A')return s;
    if(path==='/customers/cus_A')return {id:'cus_A',email:'a@example.invalid'};
    assert.fail(path);
  };
  function boot(){
    const mail=smtpService(db,{env,resolve:async()=>[{address:'8.8.8.8'}],createTransport:()=>mock});
    worker=webcare(db,{env,now:()=>clock,config:{mode:'live',configured:true},mail,request});
    return mail;
  }
  const mail=boot();
  mail.save({host:env.CRM_SMTP_HOSTS,port:587,encryption:'STARTTLS',username:'synthetic-login',
    password:'synthetic-password',senderName:'Test',sender:'test@example.invalid',replyTo:'test@example.invalid'});
  await mail.verify();
  await mail.ownerTest({requestId:randomUUID(),confirmation:'SEND TEST'});
  calls.length=0;
  const tick=async when=>{clock=when;await worker.tick()};
  await tick(clock);
  return {s,env,db,tick,calls,mock,history:()=>worker.history(),cycle:()=>worker.history().cycles[0],
    restart(){db.close();db=new DatabaseSync(path);boot()}};
}

test('Webcare preserves imported time, deduplicates repeated observations, persists on restart and adds envelope BCC',async t=>{
  const f=await setup(t);
  await f.tick(boundary);
  assert.equal(f.cycle().due,due);
  f.restart();await f.tick(due-1);assert.equal(f.calls.length,0);
  await Promise.all([f.tick(due),f.tick(due)]);
  f.restart();await f.tick(due+1000);
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.calls[0].envelope.to,['a@example.invalid','info@m.fenn.digital']);
  assert.equal(f.calls[0].subject,'Your January Webcare request');
  assert.match(f.calls[0].text,/Hi Alex,[\s\S]*30 minutes/);
  assert.doesNotMatch(f.calls[0].text,/strategy|seo|book a call|https?:/i);
  assert.equal(f.cycle().due,nextCycle(due));
  assert.equal(f.history().events[0].result,'accepted');
  await f.tick(nextCycle(due));assert.equal(f.calls.length,2);
});
test('Webcare future subscription starts after 30 days and preserves UK time over DST',async t=>{
  const f=await setup(t,{future:true});
  await f.tick(boundary+16*60000);assert.equal(f.calls.length,0);
  assert.equal(f.cycle().due,boundary+30*86400000);
  assert.equal(new Date(nextCycle(Date.parse('2027-03-10T09:00Z'))).toISOString(),'2027-04-09T08:00:00.000Z');
});
for(const [reason,change,status] of [
  ['cancellation',f=>f.s.status='canceled','stopped'],
  ['ending subscription',f=>f.s.cancel_at_period_end=true,'stopped'],
  ['different product',f=>f.s.items.data[0].price.product='prod_other','stopped'],
  ['past due',f=>f.s.status='past_due','stopped'],
  ['missing service authorisation',f=>delete f.env.CRM_WEBCARE_SERVICE_APPROVALS,'suppressed'],
  ['invalid service authorisation',f=>f.env.CRM_WEBCARE_SERVICE_APPROVALS='{','suppressed'],
  ['withdrawal',f=>f.db.exec('UPDATE marketing_permissions SET permitted=0'),'suppressed'],
  ['email DND',f=>setPreferences(f.db,'a',{global:false,email:true,sms:false}),'suppressed'],
  ['global DND',f=>setPreferences(f.db,'a',{global:true,email:false,sms:false}),'suppressed'],
  ['SMTP off',f=>f.env.CRM_SMTP_ENABLED='0','SMTP blocked']
])test('Webcare blocks '+reason,async t=>{
  const f=await setup(t);await f.tick(boundary);change(f);await f.tick(due);
  assert.equal(f.calls.length,0);assert.equal(f.history().events[0].result,status);
});
test('Webcare stages without delivery and skips stale cycles after a delayed cutover',async t=>{
  const f=await setup(t,{paused:true});
  assert.equal(f.cycle().due,due);await f.tick(due);
  assert.equal(f.calls.length,0);f.env.CRM_WEBCARE_EMAIL='1';f.env.CRM_WEBCARE_GHL_STOPPED='0';
  await f.tick(due+1000);assert.equal(f.calls.length,0);
  f.env.CRM_WEBCARE_GHL_STOPPED='1';await f.tick(due+2000);
  assert.equal(f.calls.length,0);assert.equal(f.history().events[0].result,'skipped stale');
});
test('Webcare refuses unknown anchors and handover changes',async t=>{
  const f=await setup(t,{missing:true});await f.tick(due);
  assert.equal(f.cycle(),undefined);
  f.env.CRM_WEBCARE_HANDOVER='2027-01-01T00:00:00Z';f.restart();
  await assert.rejects(f.tick(due),/configuration changed/);
  assert.equal(f.calls.length,0);
});
test('Webcare exhausts explicit retries without an endless loop',async t=>{
  const f=await setup(t);f.mock.error=Object.assign(Error(),{responseCode:451});
  for(let i=0;i<5;i++)await f.tick(due+i*300000);
  assert.equal(f.calls.length,3);assert.equal(f.cycle().state,'review retry limit');
});
test('Webcare cancellation between SMTP attempts prevents retry',async t=>{
  const f=await setup(t);f.mock.error=Object.assign(Error(),{responseCode:451});
  await f.tick(due);f.s.status='canceled';await f.tick(due+300000);
  assert.equal(f.calls.length,1);assert.equal(f.cycle().state,'stopped');
});
test('Webcare retries confirmed rejection on disk without moving the next cycle',async t=>{
  const f=await setup(t);await f.tick(boundary);
  f.mock.error=Object.assign(Error(),{responseCode:451});await f.tick(due);
  assert.equal(f.cycle().state,'retry');f.restart();delete f.mock.error;
  await f.tick(due+299999);assert.equal(f.calls.length,1);
  await f.tick(due+300000);assert.equal(f.calls.length,2);assert.equal(f.cycle().due,nextCycle(due));
});
test('Webcare holds ambiguous acceptance through restart',async t=>{
  const f=await setup(t);await f.tick(boundary);f.mock.error=Error('disconnected');
  await f.tick(due);f.restart();await f.tick(due+300000);
  assert.equal(f.calls.length,1);assert.match(f.cycle().state,/review/);
});
test('Webcare does not backfill an old send after downtime',async t=>{
  const f=await setup(t);f.restart();await f.tick(due+3600000);
  assert.equal(f.calls.length,0);assert.equal(f.cycle().due,nextCycle(due));
});
test('Webcare interrupted claim without conclusive acceptance is held',async t=>{
  const f=await setup(t);
  f.db.exec("UPDATE webcare_cycles SET state='sending'");f.restart();await f.tick(due);
  assert.equal(f.calls.length,0);assert.equal(f.cycle().state,'review interrupted submission');
});

test('Approved Webcare service never grants marketing permission or clears a suppression',async t=>{
  const f=await setup(t);
  f.db.exec('DELETE FROM marketing_permissions');
  await f.tick(boundary);await f.tick(due);
  assert.equal(f.calls.length,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM marketing_permissions').get().n,0);
  const {rememberWithdrawal}=await import('./communication-policy.mjs');
  rememberWithdrawal(f.db,'a',due);
  await f.tick(nextCycle(due));
  assert.equal(f.calls.length,1);
  assert.equal(f.history().events[0].result,'suppressed');
});

import {webcareReader} from './webcare.mjs';
test('Webcare can use a separate live reader without enabling live billing writes',()=>{
 const main={mode:'test',configured:true},read={mode:'live',configured:true,secret:'synthetic',accountId:'acct_test'};
 const env={CRM_WEBCARE_READER:'billing-notices',CRM_WEBCARE_ACCOUNT:read.accountId};
 assert.equal(webcareReader(main,read,{}),main);
 assert.equal(webcareReader(main,read,env).mode,'live');
 assert.equal(webcareReader(main,read,{...env,CRM_WEBCARE_ACCOUNT:'acct_other'}).configured,false);
 assert.equal(main.mode,'test');
});
