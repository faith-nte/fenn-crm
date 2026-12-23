import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore,atomic} from './store.mjs';
import {migrateGrowth,createOpportunity,moveOpportunity,recordMarketingPermission} from './growth.mjs';
import {migrateMarketingAutomation,saveTemplate} from './marketing-automation.mjs';
import {migrateBilling} from './stripe-billing.mjs';
import {migrateBillingNotifications} from './billing-notifications.mjs';
import {migrateOutbox,enqueue} from './native-outbox.mjs';
import {migrateCrmAutomation,saveCrmWorkflow,changeCrmWorkflow,duplicateCrmWorkflow,testCrmWorkflow,dispatchCrmEvents,approveCrmJob,crmAutomationHistory,crmJobReview,crmAutomationAlerts,runCrmAutomation as deliverCrmAutomation} from './crm-automation.mjs';
const minute=60000;
const runCrmAutomation=(db,opts={})=>{dispatchCrmEvents(db,opts.clock?.()??Date.now());return deliverCrmAutomation(db,opts)};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'fenn-auto-'));let db=openStore(dir);
 const migrate=()=>{migrateGrowth(db);migrateBilling(db);migrateBillingNotifications(db);migrateOutbox(db);migrateCrmAutomation(db)};migrate();
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
 const base=Date.now()-1000;
 const contact=(id='qa',email=id+'@example.invalid',source=null)=>db.prepare("INSERT INTO contacts VALUES(?,?,?,?,'','[]',NULL)").run(id,source,'Synthetic',email);
 const template=(kind='transactional')=>saveTemplate(db,{name:'Synthetic follow-up',kind,subject:'Hello {{name}}',body:'This is a synthetic test.'});
 const workflow=(trigger,extra={})=>{let w=saveCrmWorkflow(db,{name:'QA '+trigger,trigger,action:'review',timing:'immediate',...extra},base);return changeCrmWorkflow(db,{id:w.id,expectedVersion:w.version,status:'active'},base)};
 const reopen=()=>{db.close();db=openStore(dir);migrate();return db};
 return {get db(){return db},base,contact,template,workflow,reopen};
}
const states=db=>crmAutomationHistory(db).map(j=>j.state);
test('draft, explicit activation, duplicate, edits, pause and archive are persisted, test preview never sends',t=>{
 const f=fixture(t),db=f.db,template=f.template();
 let w=saveCrmWorkflow(db,{name:'New contact',trigger:'contact.created',action:'send_email',templateId:template.id,timing:'immediate'},f.base);
 assert.equal(w.status,'draft');f.contact();dispatchCrmEvents(db);assert.deepEqual(states(db),[]);
 const copy=duplicateCrmWorkflow(db,w.id);assert.equal(copy.status,'draft');assert.equal(testCrmWorkflow(db,copy.id).delivery,false);
 w=changeCrmWorkflow(db,{id:w.id,expectedVersion:w.version,status:'active'},f.base);
 f.contact('qa2');dispatchCrmEvents(db);assert.deepEqual(states(db),['held']);
 assert.throws(()=>changeCrmWorkflow(db,{id:w.id,expectedVersion:1,status:'paused'}));
 w=changeCrmWorkflow(db,{id:w.id,expectedVersion:w.version,status:'paused'});assert.deepEqual(states(db),['cancelled']);
 w=changeCrmWorkflow(db,{id:w.id,expectedVersion:w.version,status:'archived'});assert.throws(()=>changeCrmWorkflow(db,{id:w.id,expectedVersion:w.version,status:'active'}));
});
test('imported contacts and historical held opportunity events do not backfill; rolled back native event disappears',t=>{
 const f=fixture(t),db=f.db;f.workflow('contact.created');f.contact('import','import@example.invalid','source');
 assert.throws(()=>atomic(db,()=>{f.contact('rollback');throw Error('rollback')}));
 dispatchCrmEvents(db);assert.equal(crmAutomationHistory(db).length,0);
 f.contact('real');dispatchCrmEvents(db);assert.equal(crmAutomationHistory(db).length,1);
 dispatchCrmEvents(db);assert.equal(crmAutomationHistory(db).length,1);
});
test('new enquiry (new opportunity) and stage condition dispatch only committed state once',async t=>{
 const f=fixture(t),db=f.db;f.contact();f.workflow('opportunity.created');f.workflow('opportunity.stage_changed',{stage:'qualified'});
 createOpportunity(db,{id:'opp',contactId:'qa',title:'Synthetic enquiry'},f.base+100);dispatchCrmEvents(db);
 moveOpportunity(db,{id:'opp',expectedVersion:1,stage:'qualified'},f.base+200);dispatchCrmEvents(db);
 assert.equal(crmAutomationHistory(db).length,2);await runCrmAutomation(db,{clock:()=>f.base+500});assert.deepEqual(states(db).sort(),['cancelled','review']);
});
test('appointment booking, reschedule, cancellation, and reminder offset are persisted',async t=>{
 const f=fixture(t),db=f.db;f.contact();const start=Date.now()+60*minute;
 f.workflow('appointment.booked',{timing:'before_appointment',offsetMs:15*minute});f.workflow('appointment.rescheduled',{timing:'before_appointment',offsetMs:15*minute});f.workflow('appointment.cancelled');
 db.prepare("INSERT INTO bookings VALUES('b','qa','Synthetic','qa@example.invalid','',?,?,?,?,'pending','demo',?)").run(start,start+minute,start,start+minute,f.base);
 db.exec("UPDATE bookings SET state='confirmed' WHERE id='b'");await runCrmAutomation(db);
 let jobs=crmAutomationHistory(db);assert.equal(jobs[0].due_at,start-15*minute);assert.equal(jobs[0].state,'pending');
 db.prepare("UPDATE bookings SET starts=?,ends=? WHERE id='b'").run(start+minute,start+2*minute);await runCrmAutomation(db);
 assert.deepEqual(states(db),['pending','cancelled']);
 db.exec("UPDATE bookings SET state='released' WHERE id='b'");await runCrmAutomation(db);
 assert.deepEqual(states(db),['review','cancelled','cancelled']);
});
test('scheduled delay survives restart and approval; disabled gate never calls provider',async t=>{
 const f=fixture(t);const template=f.template();f.workflow('contact.created',{action:'send_email',templateId:template.id,timing:'delay',offsetMs:minute});f.contact();
 dispatchCrmEvents(f.db);let j=crmAutomationHistory(f.db)[0];assert.equal(crmJobReview(f.db,j.id).recipient,'qa@example.invalid');approveCrmJob(f.db,{id:j.id,confirmation:'APPROVE EMAIL'});
 const db=f.reopen();let calls=0;const opts={mail:{send:async()=>{calls++}},approvedMailbox:'owner@example.invalid',mailbox:()=> 'owner@example.invalid'};
 await runCrmAutomation(db,{...opts,enabled:true,clock:()=>j.due_at-1});assert.equal(calls,0);
 await runCrmAutomation(db,{...opts,clock:()=>j.due_at});assert.equal(calls,0);
 await runCrmAutomation(db,{...opts,enabled:true,clock:()=>j.due_at});assert.equal(calls,1);assert.deepEqual(states(db),['sent']);
 await runCrmAutomation(db,{...opts,enabled:true,clock:()=>j.due_at+minute});assert.equal(calls,1);
});
test('retry backoff and dead letter reuse request ID; audit never stores raw error',async t=>{
 const f=fixture(t),db=f.db;f.workflow('contact.created',{action:'send_email',templateId:f.template().id});f.contact();dispatchCrmEvents(db);
 const j=crmAutomationHistory(db)[0];approveCrmJob(db,{id:j.id,confirmation:'APPROVE EMAIL'});let time=j.due_at,ids=[];
 const opts={enabled:true,approvedMailbox:'owner@example.invalid',mailbox:()=> 'owner@example.invalid',clock:()=>time,mail:{send:async({requestId})=>{ids.push(requestId);throw Error('DO NOT LOG SECRET FIXTURE')}}};
 for(let i=0;i<4;i++){await runCrmAutomation(db,opts);time=crmAutomationHistory(db)[0].next_at}
 assert.deepEqual(ids,Array(4).fill(j.id));assert.deepEqual(states(db),['failed']);assert.equal(crmAutomationHistory(db)[0].attempts,4);assert.equal(crmAutomationAlerts(db).failedJobCount,1);assert.equal(crmAutomationAlerts(db).jobs[0].id,j.id);
 assert.equal(db.prepare("SELECT count(*) n FROM native_automation_audit WHERE reason LIKE '%SECRET FIXTURE%'").get().n,0);
});
test('interrupted send recovery uses same request ID, sender mismatch blocks',async t=>{
 const f=fixture(t),db=f.db;f.workflow('contact.created',{action:'send_email',templateId:f.template().id});f.contact();dispatchCrmEvents(db);
 const j=crmAutomationHistory(db)[0];approveCrmJob(db,{id:j.id,confirmation:'APPROVE EMAIL'});
 db.prepare("UPDATE crm_automation_jobs SET state='sending',attempts=1,lease_until=? WHERE id=?").run(j.due_at,j.id);
 let seen=[];const opts={enabled:true,approvedMailbox:'owner@example.invalid',mailbox:()=> 'wrong@example.invalid',clock:()=>j.due_at+minute,mail:{send:async p=>seen.push(p.requestId)}};
 await runCrmAutomation(db,opts);assert.equal(seen.length,0);
 await runCrmAutomation(db,{...opts,mailbox:()=> 'owner@example.invalid'});assert.deepEqual(seen,[j.id]);assert.deepEqual(states(db),['sent']);
});
test('marketing requires consent at enqueue and at delivery; transactional does not require marketing opt-in',async t=>{
 const f=fixture(t),db=f.db;f.workflow('opportunity.created',{action:'send_email',templateId:f.template('marketing').id});
 f.contact();createOpportunity(db,{id:'a',contactId:'qa',title:'Synthetic'},f.base+100);dispatchCrmEvents(db);assert.deepEqual(states(db),['cancelled']);
 recordMarketingPermission(db,'qa',true,'Synthetic consent');createOpportunity(db,{id:'b',contactId:'qa',title:'Synthetic'},f.base+200);dispatchCrmEvents(db);
 const j=crmAutomationHistory(db)[0];assert.equal(j.state,'held');approveCrmJob(db,{id:j.id,confirmation:'APPROVE EMAIL'});
 recordMarketingPermission(db,'qa',false,'Synthetic revocation');await runCrmAutomation(db,{mail:{send:()=>assert.fail('must not send')},enabled:true,approvedMailbox:'owner@example.invalid',mailbox:()=> 'owner@example.invalid'});
 assert.deepEqual(states(db),['cancelled','cancelled']);
});
test('recipient changes invalidate approval; no approval, no send; template version pinned',async t=>{
 const f=fixture(t),db=f.db;const template=f.template();f.workflow('contact.created',{action:'send_email',templateId:template.id});f.contact();dispatchCrmEvents(db);
 const j=crmAutomationHistory(db)[0];const opts={mail:{send:()=>assert.fail('must not send')},enabled:true,approvedMailbox:'owner@example.invalid',mailbox:()=> 'owner@example.invalid'};
 await runCrmAutomation(db,opts);assert.equal(states(db)[0],'held');
 saveTemplate(db,{...template,expectedVersion:template.version,body:'Changed template'});
 assert.equal(db.prepare('SELECT template_version FROM crm_automation_jobs WHERE id=?').get(j.id).template_version,1);
 approveCrmJob(db,{id:j.id,confirmation:'APPROVE EMAIL'});db.exec("UPDATE contacts SET email='changed@example.invalid' WHERE id='qa'");
 await runCrmAutomation(db,opts);assert.deepEqual(states(db),['cancelled']);
});

test('activation never replays an event already in the outbox, even at the same timestamp',t=>{
 const f=fixture(t),db=f.db;f.contact();f.workflow('contact.created');dispatchCrmEvents(db);assert.equal(crmAutomationHistory(db).length,0);
 f.contact('after');dispatchCrmEvents(db);assert.equal(crmAutomationHistory(db).length,1);
});
test('synthetic condition preview selects a match and mismatch without job creation',t=>{
 const f=fixture(t),db=f.db;const w=f.workflow('opportunity.stage_changed',{stage:'won'});
 assert.equal(testCrmWorkflow(db,w.id,'new').conditionMatches,false);
 assert.equal(testCrmWorkflow(db,w.id,'won').conditionMatches,true);
 assert.equal(crmAutomationHistory(db).length,0);
});

test('one native outbox handles producer and distinct signed-style event IDs without duplicate business actions',t=>{
 const f=fixture(t),db=f.db;f.workflow('contact.created');f.contact();dispatchCrmEvents(db);
 enqueue(db,{eventId:'qa-external-redelivery-1',eventType:'contact.created',schemaVersion:1,createdAt:Date.now(),sourceModule:'contacts',recordId:'qa',correlationId:'qa-trace',data:{}});
 dispatchCrmEvents(db);assert.equal(crmAutomationHistory(db).length,1);
 assert.equal(db.prepare("SELECT count(*) n FROM native_receipts").get().n,2);
 assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name LIKE 'crm_contact_%'").get().n,0);
});
