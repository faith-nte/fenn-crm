import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore} from './store.mjs';
import {migrateGrowth,recordMarketingPermission,createCampaignDraft,createOpportunity} from './growth.mjs';
import {migrateBilling} from './stripe-billing.mjs';
import {migrateBillingNotifications} from './billing-notifications.mjs';
import {migrateOutbox} from './native-outbox.mjs';
import {saveTemplate} from './marketing-automation.mjs';
import {migrateCrmAutomation,dispatchCrmEvents,approveCrmJob,runCrmAutomation,saveCrmWorkflow} from './crm-automation.mjs';
import {migrateCampaigns,campaigns,campaignAction,runCampaigns} from './marketing-campaigns.mjs';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'fenn-campaigns-'));
  const db=openStore(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
  migrateGrowth(db);migrateBilling(db);migrateBillingNotifications(db);migrateOutbox(db);migrateCrmAutomation(db);
  migrateCampaigns(db);migrateCampaigns(db);
  let now=Date.now();
  function contact(id,tag='customer',permitted=true,email=id+'@example.invalid',archive=null){
    db.prepare("INSERT INTO contacts VALUES(?,NULL,?,?,'',?,?)").run(id,id,email,JSON.stringify([tag]),archive);
    if(permitted!==null)recordMarketingPermission(db,id,permitted,'Synthetic',now);
  }
  contact('Alex');
  const tpl=saveTemplate(db,{name:'Welcome',kind:'marketing',subject:'Hi {{name}}',body:'First'});
  const steps=[{templateId:tpl.id,delayMinutes:0}];
  const post=payload=>campaignAction(db,payload,now);
  const row=id=>campaigns(db).campaigns.find(c=>c.id===id);
  const draft=extra=>post({action:'save',title:'Newsletter',kind:'email',contactIds:['Alex'],steps,...extra}).id;
  const act=(id,action,extra={})=>post({id,revision:row(id).revision,action,...extra});
  const start=id=>act(id,'schedule',{executeAt:now+10});
  const tick=(elapsed=0)=>{now+=elapsed;runCampaigns(db,now);dispatchCrmEvents(db,now)};
  const jobs=()=>db.prepare("SELECT * FROM crm_automation_jobs WHERE trigger='marketing.step' ORDER BY rowid").all();
  const approve=j=>approveCrmJob(db,{id:j.id,confirmation:'APPROVE EMAIL'},now);
  const sent=[];
  const deliver=(campaignEnabled=true)=>runCrmAutomation(db,{
    clock:()=>now,enabled:true,campaignEnabled,mailbox:()=> 'owner@example.invalid',
    approvedMailbox:'owner@example.invalid',mail:{send:async m=>sent.push(m)}
  });
  return {db,contact,tpl,steps,post,row,draft,act,start,tick,jobs,approve,deliver,sent};
}

test('legacy drafts and native workflow definitions remain intact, versioned edits and duplication are safe',t=>{
  const {db,act,row,post,steps}=fixture(t);
  createCampaignDraft(db,{id:'original',title:'Archive',subject:'Hi',body:'Original',contactIds:['Alex']});
  assert.equal(row('original').body,'Original');
  assert.deepEqual(row('original').contactIds,['Alex']);
  const copy=act('original','duplicate');
  assert.equal(row(copy.id).body,'Original');
  act(copy.id,'save',{title:'Copy',kind:'email',steps,contactIds:['Alex']});
  assert.throws(()=>post({action:'save',id:copy.id,revision:1,title:'Stale'}),/changed/);
  assert.equal(row(copy.id).subject,'Hi {{name}}');
  assert.equal(row('original').subject,'Hi');
  const w=saveCrmWorkflow(db,{name:'CRM trigger',trigger:'contact.created',action:'send_email',timing:'immediate',templateId:steps[0].templateId});
  assert.equal(row(w.id).kind,'workflow');
  assert.equal(row(w.id).revision,w.version);
  assert.throws(()=>act(w.id,'schedule'));
});

test('dynamic Smart Lists enforce conjunctive rules, manual/list exclusions and address-level suppression',t=>{
  const {db,contact,post,draft,start,tick,jobs}=fixture(t);
  contact('Bob','customer',false);contact('Clare','customer',null);contact('Donna','customer',true,'donna@example.invalid','{"dnd":true}');
  contact('One','customer',true,'shared@example.invalid');contact('Two','other',false,'SHARED@example.invalid');
  contact('Three','customer',true,'bad');contact('Four','customer',true,'four@example.invalid','bad archive');
  const listIds=[post({action:'list',name:'Clients',tag:'Customer'}).id];
  assert.throws(()=>post({action:'list',name:'CLIENTS',search:'alex'}),/in use/);
  const selected=post({action:'preview',listIds,contactIds:['Alex','Alex']});
  assert.deepEqual(selected.eligible,[{contactId:'Alex'}]);
  assert.equal(selected.excluded.length,6);
  const excludeListIds=[post({action:'list',name:'Skip',search:'alEX',stage:'new'}).id];
  assert.equal(post({action:'preview',listIds,excludeListIds}).eligible.length,1);
  createOpportunity(db,{id:'o',contactId:'Alex',title:'Synthetic'});
  assert.equal(post({action:'preview',listIds,excludeListIds}).eligible.length,0);
  assert.equal(post({action:'preview',listIds,excludeIds:['Alex']}).eligible.length,0);
  const id=draft({contactIds:[],listIds});
  start(id);
  contact('AddedLater');
  tick(10);tick();
  assert.deepEqual(jobs().map(j=>j.contact_id).sort(),['AddedLater','Alex']);
  assert(jobs().every(j=>j.state==='held'));
});

test('ordered native sequence pins versions, requires approval per step, and delays relative to actual sends',async t=>{
  const {db,draft,tpl,steps,row,start,tick,jobs,approve,deliver,sent}=fixture(t);
  const id=draft({kind:'sequence',steps:[...steps,{templateId:tpl.id,delayMinutes:2}]});
  start(id);
  saveTemplate(db,{...tpl,expectedVersion:1,body:'Changed after scheduling'});
  tick(9);assert.equal(jobs().length,0);
  tick(1);tick();assert.equal(jobs().length,1);
  await deliver();assert.equal(sent.length,0);
  approve(jobs()[0]);
  await deliver(false);assert.equal(sent.length,0);
  tick(5000);await deliver();assert.equal(sent[0].body,'First');
  tick(119999);assert.equal(jobs().length,1);
  tick(1);tick();assert.equal(jobs().length,2);
  assert.equal(jobs()[1].state,'held');
  approve(jobs()[1]);await deliver();await deliver();tick();
  assert.equal(row(id).status,'completed');
  assert.equal(row(id).sent,2);assert.equal(row(id).recipients,1);
  assert.deepEqual(sent.map(m=>m.body),['First','First']);
  assert.deepEqual(db.prepare('SELECT step FROM marketing_sends ORDER BY step').all().map(r=>r.step),[1,2]);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
});

test('pause revokes approvals, resume needs fresh review, cancellation prevents pending actions',async t=>{
  const {draft,act,start,tick,jobs,approve,deliver,sent,row}=fixture(t);
  const id=draft();start(id);act(id,'pause');tick(30);
  assert.equal(jobs().length,0);act(id,'resume');tick();
  approve(jobs()[0]);act(id,'pause');await deliver();
  assert.equal(jobs()[0].state,'held');assert.equal(jobs()[0].approved_at,null);
  assert.throws(()=>approve(jobs()[0]));
  act(id,'resume');await deliver();assert.equal(sent.length,0);
  approve(jobs()[0]);act(id,'cancel');await deliver();tick();
  assert.equal(row(id).status,'cancelled');assert.equal(sent.length,0);
  assert.equal(jobs()[0].state,'cancelled');
});

test('consent and list membership rechecked between approval and send',async t=>{
  const {db,post,draft,start,tick,jobs,approve,deliver,sent,contact}=fixture(t);
  contact('Jane');
  const id=draft({contactIds:[],listIds:[post({action:'list',name:'Members',tag:'customer'}).id]});
  start(id);tick(11);jobs().forEach(approve);
  recordMarketingPermission(db,'Alex',false,'Withdrawn');
  db.exec("UPDATE contacts SET tags='[]' WHERE id='Jane'");
  await deliver();
  assert.deepEqual(jobs().map(j=>j.state),['cancelled','cancelled']);
  assert.equal(sent.length,0);
});

test('rejects mismatched templates, invalid delays, empty schedules and stale versions',t=>{
  const {db,tpl,draft,steps,act,start}=fixture(t);
  assert.throws(()=>draft({steps:[{templateId:'builtin-payment_receipt'}]}),/marketing/);
  assert.throws(()=>draft({kind:'sequence',steps:[...steps,...steps]}),/delay/);
  assert.throws(()=>start(draft({kind:'sequence'})),/step/);
  assert.throws(()=>start(draft({contactIds:[]})),/eligible/);
  const id=draft();
  assert.throws(()=>act(id,'schedule',{executeAt:0}),/future/);
  saveTemplate(db,{...tpl,expectedVersion:1,body:'Replacement'});
  assert.throws(()=>start(id),/changed/);
});

test('approved campaign waits for SMTP and records only authenticated delivery evidence',async t=>{
  const {smtpService,postmarkEvent}=await import('./smtp.mjs');
  const {statistics}=await import('./marketing-stats.mjs');
  const {db,contact,draft,start,tick,jobs,approve}=fixture(t);
  contact('owner');
  const id=draft({});
  start(id);tick(10);tick();
  approve(jobs()[0]);
  const calls=[];
  const secret=crypto.randomUUID();
  const env={CRM_URL:'https://crm.example.com',CRM_UNSUBSCRIBE_VERIFIED:'1',CRM_SMTP_KEY:Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64'),
    CRM_SMTP_HOSTS:'relay.example.invalid',CRM_SMTP_OWNER:'owner@example.invalid',
    CRM_SMTP_ENABLED:'1',CRM_SMTP_TEST:'1',CRM_POSTMARK_WEBHOOK_SECRET:secret};
  const mail=smtpService(db,{env,resolve:async()=>[{address:'8.8.8.8'}],createTransport:()=>({
    verify:async()=>true,sendMail:async m=>{calls.push(m);return {accepted:m.envelope.to}}
  })});
  const sender='sender@example.invalid';
  const now=jobs()[0].next_at+100;
  const run=()=>runCrmAutomation(db,{mail,mailbox:mail.mailbox,enabled:true,campaignEnabled:true,
    approvedMailbox:sender,clock:()=>now});
  await run();
  assert.equal(calls.length,0);
  assert.equal(jobs()[0].attempts,0);
  mail.save({host:env.CRM_SMTP_HOSTS,port:465,encryption:'TLS',username:'synthetic',password:'synthetic',
    senderName:'Demo',sender,replyTo:sender});
  await mail.verify();
  await mail.ownerTest({confirmation:'SEND TEST',requestId:crypto.randomUUID()});
  await run();await run();
  assert.equal(calls.length,2);
  assert.equal(calls[1].to.address,'alex@example.invalid');
  assert.equal(calls[1].headers['List-Unsubscribe-Post'],'List-Unsubscribe=One-Click');
  assert.deepEqual(calls[1].envelope.to,['alex@example.invalid','info@m.fenn.digital']);
  assert.equal(jobs()[0].state,'sent');
  assert.equal(db.prepare('SELECT count(*) n FROM gmail_delivery').get().n,0);
  const metrics=()=>statistics(db,{campaign:id},now).current;
  assert.equal(metrics().sent,1);
  assert.equal(metrics().delivered,null);
  postmarkEvent(db,'Basic '+Buffer.from('fenn:'+secret).toString('base64'),
    {RecordType:'Delivery',Metadata:{fenn:calls[1].headers['X-PM-Metadata-fenn']}},secret);
  assert.equal(metrics().delivered,1);
  assert.equal(metrics().opened,null);
});

test('Grouped lists block scheduled edits, withdrawal and exclusion changes before send',async t=>{
 const {db,post,draft,start,tick,jobs,approve,deliver,sent,contact}=fixture(t);
 const {migrateContacts}=await import('./contact-management.mjs');
 migrateContacts(db);contact('Jane');
 const tree={join:'any',rules:[{field:'tag',op:'is',value:'customer'}]};
 const list=post({action:'listSave',name:'Active clients',tree});
 const id=draft({contactIds:[],listIds:[list.id]});
 start(id);
 assert.throws(()=>post({action:'listSave',...list,name:'Changed',tree}),/campaign/);
 assert.throws(()=>post({action:'listDelete',...list}),/campaign/);
 tick(11);assert.equal(jobs().length,2);jobs().forEach(approve);
 recordMarketingPermission(db,'Alex',false,'Withdrawn');
 db.exec("UPDATE contacts SET tags='[]' WHERE id='Jane'");
 await deliver();assert.equal(sent.length,0);
 assert.deepEqual(jobs().map(j=>j.state),['cancelled','cancelled']);
});
