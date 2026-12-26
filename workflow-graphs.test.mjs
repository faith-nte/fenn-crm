import {saveContact,migrateContacts,contactDetail} from './contact-management.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore,atomic} from './store.mjs';
import {migrateGrowth,recordMarketingPermission,createOpportunity} from './growth.mjs';
import {migrateBilling} from './stripe-billing.mjs';
import {migrateBillingNotifications} from './billing-notifications.mjs';
import {migrateOutbox,worker} from './native-outbox.mjs';
import {migrateCrmAutomation,crmEventHandlers,runCrmAutomation} from './crm-automation.mjs';
import {migratePreferences,preferences,setPreferences,communicationAllowed} from './communication-policy.mjs';
import {sendGraphTest,migrateGraphs,graphOperation,graphWorkspace,graphHandlers,reconcileGraphFailures} from './workflow-graphs.mjs';
import {saveTemplate} from './marketing-automation.mjs';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'fenn-graph-'));let db=openStore(dir),clock=Date.now()+1000;
 const migrate=()=>{migrateGrowth(db);migrateBilling(db);migrateBillingNotifications(db);migrateOutbox(db);migrateCrmAutomation(db);migratePreferences(db);migrateGraphs(db)};migrate();
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
 const drain=()=>{worker(db,{handlers:graphHandlers(crmEventHandlers),now:()=>clock,maxAttempts:2}).drain(100);reconcileGraphFailures(db,clock)};
 const op=(operation,payload={})=>graphOperation(db,{operation,...payload},clock);
 const save=(actions,trigger='contact.created')=>op('save',{name:'Synthetic workflow',definition:{trigger,actions}});
 const publish=w=>op('publish',{id:w.id,revision:w.revision,confirmation:'PUBLISH'});
 const enable=()=>op('settings',{enabled:true,confirmation:'ENABLE WORKFLOWS'});
 const contact=(id='qa',source=null,email=id+'@example.invalid')=>db.prepare("INSERT INTO contacts VALUES(?,?,?,?,'+447000000000','[]',NULL)").run(id,source,'Synthetic',email);
 const tags=id=>JSON.parse(db.prepare('SELECT tags FROM contacts WHERE id=?').get(id).tags);
 const enroll=()=>db.prepare('SELECT * FROM workflow_enrolments ORDER BY rowid').all();
 const template=(kind='transactional')=>saveTemplate(db,{name:'Synthetic email',kind,subject:'Hello {{name}}',body:'Synthetic only'});
 return {get db(){return db},advance:n=>clock+=n,now:()=>clock,drain,op,save,publish,enable,contact,tags,enroll,template,reopen(){db.close();db=openStore(dir);migrate()}};
}
test('draft/publish, global gate, no historical/imported enrolment, folders and copy',t=>{
 const f=fixture(t);const w=f.save([{type:'add_tag',value:'QA'}]);f.contact('before');f.drain();assert.equal(f.enroll().length,0);
 assert.throws(()=>f.op('publish',{id:w.id,revision:w.revision}));const p=f.publish(w);f.contact('disabled');f.drain();assert.equal(f.enroll().length,0);
 f.enable();f.contact('imported','archive-id');f.contact('after');f.drain();assert.deepEqual(f.tags('after'),['QA']);assert.deepEqual(f.tags('imported'),[]);assert.equal(f.enroll().length,1);
 const copy=f.op('duplicate',{id:p.id,revision:p.revision});assert.equal(copy.status,'draft');assert.equal(f.op('test',{id:copy.id,revision:copy.revision}).delivery,false);
 f.op('folder',{name:'Synthetic folder'});assert.equal(graphWorkspace(f.db).folders.length,1);
});
test('delay survives restart; false branch skips action and workflow-generated updates do not recursively enrol',t=>{
 const f=fixture(t);f.enable();f.publish(f.save([{type:'add_tag',value:'unexpected'}],'contact.updated'));
 f.publish(f.save([{type:'wait',minutes:1},{type:'condition',value:'missing',ifFalse:3},{type:'add_tag',value:'wrong'},{type:'add_tag',value:'right'}]));
 f.contact();f.drain();assert.equal(f.enroll()[0].state,'waiting');f.reopen();f.advance(59999);f.drain();assert.deepEqual(f.tags('qa'),[]);f.advance(1);f.drain();assert.deepEqual(f.tags('qa'),['right']);assert.equal(f.enroll().length,1);assert.equal(f.enroll()[0].state,'completed');f.drain();assert.equal(f.enroll().length,1);
});
test('new draft does not mutate published version; pause cancels queued continuation',t=>{
 const f=fixture(t);f.enable();let w=f.publish(f.save([{type:'wait',minutes:1},{type:'add_tag',value:'old'}]));f.contact();f.drain();
 w=f.op('save',{id:w.id,revision:w.revision,name:'Renamed',definition:{trigger:'contact.created',actions:[{type:'add_tag',value:'new'}]}});
 assert.equal(JSON.parse(f.db.prepare('SELECT definition FROM workflow_versions WHERE workflow_id=?').get(w.id).definition).actions[1].value,'old');
 f.op('pause',{id:w.id,revision:w.revision});f.advance(60000);f.drain();assert.equal(f.enroll()[0].state,'cancelled');assert.deepEqual(f.tags('qa'),[]);
});
test('automatic email uses existing delivery queue, pinned template, no provider call when gate disabled, DND cancels pending email',async t=>{
 const f=fixture(t);f.enable();const template=f.template();f.publish(f.save([{type:'send_email',templateId:template.id},{type:'add_tag',value:'delivered'}]));f.contact();recordMarketingPermission(f.db,'qa',true,'Synthetic opt-in');f.drain();
 const j=f.db.prepare('SELECT * FROM crm_automation_jobs').get();assert.equal(j.state,'pending');assert.equal(j.approved_at,f.now());assert.equal(f.enroll()[0].state,'waiting_email');assert.equal(j.template_version,1);
 let sends=0;
 const opts={mail:{send:async()=>sends++},approvedMailbox:'owner@example.invalid',mailbox:()=> 'owner@example.invalid',clock:f.now};
 await runCrmAutomation(f.db,opts);assert.equal(sends,0);
 atomic(f.db,()=>setPreferences(f.db,'qa',{global:false,email:true,sms:false},'owner',f.now()));await runCrmAutomation(f.db,{...opts,enabled:true});f.drain();assert.equal(sends,0);assert.equal(f.enroll()[0].state,'cancelled');assert.deepEqual(f.tags('qa'),[]);
});
test('automatic synthetic email advances once with native job completion',async t=>{
 const f=fixture(t);f.enable();f.publish(f.save([{type:'send_email',templateId:f.template().id},{type:'add_tag',value:'delivered'}]));f.contact();recordMarketingPermission(f.db,'qa',true,'Synthetic opt-in');f.drain();
 let calls=0;
 await runCrmAutomation(f.db,{enabled:true,mail:{send:async()=>calls++},approvedMailbox:'owner@example.invalid',mailbox:()=> 'owner@example.invalid',clock:f.now});f.drain();assert.equal(calls,1);assert.deepEqual(f.tags('qa'),['delivered']);assert.equal(f.enroll()[0].state,'completed');
});
test('DND actions and direct owner changes audit and emit; channel-specific restrictions and withdrawal survive restart',t=>{
 const f=fixture(t);f.enable();f.publish(f.save([{type:'enable_dnd',channel:'sms'}]));f.contact();f.drain();assert.equal(preferences(f.db,'qa').sms,true);assert.equal(communicationAllowed(f.db,'qa','sms'),false);assert.equal(communicationAllowed(f.db,'qa','email'),true);
 assert.equal(f.db.prepare("SELECT count(*) n FROM native_outbox WHERE type='contact.dnd_changed'").get().n,1);assert.throws(()=>atomic(f.db,()=>setPreferences(f.db,'qa',{global:false,email:false,sms:false},'workflow')));
 recordMarketingPermission(f.db,'qa',true,'Synthetic explicit permission');assert.equal(communicationAllowed(f.db,'qa','email','marketing'),true);
 recordMarketingPermission(f.db,'qa',false,'Synthetic withdrawal');f.contact('duplicate',null,'qa@example.invalid');recordMarketingPermission(f.db,'duplicate',true,'Synthetic explicit permission');
 f.reopen();assert.equal(communicationAllowed(f.db,'duplicate','email','marketing'),false);assert.equal(communicationAllowed(f.db,'qa','email','transactional'),true);assert.equal(f.db.prepare('SELECT count(*) n FROM contact_preference_audit').get().n,1);
});
test('unsupported triggers/actions, invalid branch, optimistic concurrency rejected',t=>{
 const f=fixture(t);assert.throws(()=>f.save([{type:'send_sms'}]));assert.throws(()=>f.save([{type:'add_tag',value:'x'}],'form.submitted'));assert.throws(()=>f.save([{type:'condition',value:'x',ifFalse:0}]));const w=f.save([{type:'add_tag',value:'x'}]);f.publish(w);assert.throws(()=>f.op('pause',{id:w.id,revision:w.revision}));
});
test('outbox retries exhausted become failed enrolment and execution log',t=>{
 const f=fixture(t);f.enable();f.publish(f.save([{type:'add_tag',value:'x'}]));f.contact();f.db.prepare("UPDATE contacts SET tags='broken-json' WHERE id='qa'").run();f.drain();assert.equal(f.enroll()[0].state,'running');f.advance(1000);f.drain();assert.equal(f.enroll()[0].state,'failed');assert.equal(graphWorkspace(f.db,f.enroll()[0].workflow_id).logs[0].state,'failed');
});
test('verified linked Gmail inbound and replies enrol, historical mail does not',t=>{
 const f=fixture(t);f.contact();f.enable();f.publish(f.save([{type:'add_tag',value:'incoming'}],'email.received'));f.publish(f.save([{type:'add_tag',value:'reply'}],'customer.replied'));
 f.db.exec("INSERT INTO conversations VALUES('thread','qa')");
 const message=(id,dir,sent)=>{f.db.prepare("INSERT INTO conversation_messages VALUES(?,?,?,'TYPE_EMAIL',?,?, 'Synthetic','Synthetic','text/plain','[]')").run(id,'thread',sent,dir,dir==='inbound'?'received':'sent');f.db.prepare('INSERT INTO conversation_email_links VALUES(?,?,?,?,?)').run(id,'<'+id+'@example.invalid>','owner@example.invalid',id,'gmailthread')};
 message('old','inbound',f.now()-60000);f.drain();assert.deepEqual(f.tags('qa'),[]);
 message('out','outbound',f.now());f.advance(1);message('in','inbound',f.now());f.drain();assert.deepEqual(new Set(f.tags('qa')),new Set(['incoming','reply']));assert.equal(f.enroll().length,2);
});
test('stage action uses existing opportunity history and outbox within same transaction',t=>{
 const f=fixture(t);f.contact();f.enable();f.publish(f.save([{type:'move_stage',stage:'qualified'}],'opportunity.created'));
 createOpportunity(f.db,{id:'synthetic-opp',contactId:'qa',title:'Synthetic enquiry'},f.now());f.drain();
 assert.equal(f.db.prepare("SELECT stage FROM opportunities WHERE id='synthetic-opp'").get().stage,'qualified');assert.equal(f.db.prepare("SELECT count(*) n FROM opportunity_history WHERE opportunity_id='synthetic-opp'").get().n,2);assert.equal(f.enroll()[0].state,'completed');
});

test('native tag addition and removal enrol once and workflow tag writes cannot recurse',t=>{
 const f=fixture(t);migrateContacts(f.db);f.enable();
 f.publish(f.save([{type:'add_tag',value:'Derived'}],'contact.tag_added'));
 f.publish(f.save([{type:'enable_dnd',channel:'email'}],'contact.tag_removed'));
 f.contact();f.drain();
 f.db.exec(`UPDATE contacts SET tags='["Manual"]' WHERE id='qa'`);f.drain();
 assert.deepEqual(f.tags('qa'),['Manual','Derived']);
 assert.equal(f.enroll().length,1);
 f.db.exec(`UPDATE contacts SET tags='["Derived"]' WHERE id='qa'`);f.drain();
 assert.equal(f.enroll().length,2);
 assert.equal(preferences(f.db,'qa').email,true);
 const detail=contactDetail(f.db,'qa');
 assert.equal(detail.workflows.length,2);
 assert.ok(detail.steps.length>=2);
});

test('preview unsaved steps, tag matching and personalised email without writing',t=>{
 const f=fixture(t),template=f.template(),w=f.save([{type:'wait',minutes:1}]);
 const ref={id:w.id,revision:w.revision};
 const definition={trigger:'appointment.confirmed',actions:[
  {type:'add_tag',value:'Ready'},{type:'condition',value:'ready',ifFalse:4},
  {type:'wait',minutes:30},{type:'send_email',templateId:template.id},
  {type:'remove_tag',value:'READY'},{type:'condition',value:'Ready',ifFalse:7},
  {type:'send_email',templateId:template.id}
 ]};
 const changes=()=>f.db.prepare('SELECT total_changes() AS n').get().n;
 const before=changes();
 for(const payload of [{definition},{...ref,definition}]){
  const r=f.op('test',payload);
  assert.equal(r.delivery,false);
  assert.equal(r.delayMinutes,30);
  assert.deepEqual(r.steps.map(s=>s.step),[1,2,3,4,5,6]);
  assert.deepEqual(r.steps[3].preview,{subject:'Hello Alex',body:'Synthetic only'});
 }
 assert.equal(f.op('test',ref).delayMinutes,1);
 assert.throws(()=>f.op('test',{...ref,definition,revision:0}));
 assert.equal(changes(),before);
});

test('workflow contact preview and explicit single-email delivery recheck contact and consent',async t=>{
 const f=fixture(t),template=f.template('marketing');
 f.contact();
 f.db.prepare('UPDATE contacts SET tags=?,name=? WHERE id=?').run('["ready"]','Rae Example','qa');
 const definition={trigger:'contact.created',actions:[{type:'condition',value:'Ready',ifFalse:3},{type:'wait',minutes:5},{type:'send_email',templateId:template.id}]};
 const target={id:'qa'},calls=[];
 const options={enabled:true,mail:{mailbox:()=>'owner@example.invalid',send:async m=>{calls.push(m);return {accepted:true}}}};
 const preview=(who=target)=>f.op('test',{target:who,definition}).steps.at(-1);
 assert.match(preview().blocked,/permission/);
 assert.equal(preview().preview.subject,'Hello Rae');
 assert.equal(preview({email:'QA@example.invalid'}).step,3);
 assert.equal(preview({email:'other@example.invalid'}).step,1);
 recordMarketingPermission(f.db,'qa',true,'Synthetic permission');
 const req={definition,target,step:3,fingerprint:preview().fingerprint,confirmation:'SEND TEST',requestId:'12345678-4321-4321-8123-123456789abc'};
 assert.ok(req.fingerprint);
 const send=(changes={})=>sendGraphTest(f.db,{...req,...changes},options);
 await assert.rejects(send({confirmation:''}));
 await assert.rejects(send({step:1}));
 await assert.rejects(sendGraphTest(f.db,req,{...options,enabled:false}));
 await assert.rejects(send({target:{email:'other@example.invalid'}}));
 f.db.exec("UPDATE contacts SET name='Someone else'");
 await assert.rejects(send());
 f.db.exec("UPDATE contacts SET name='Rae Example'");
 setPreferences(f.db,'qa',{global:false,email:true,sms:false});
 await assert.rejects(send());
 setPreferences(f.db,'qa',{global:false,email:false,sms:false});
 assert.equal(calls.length,0);
 await send({subject:'ignored',email:'ignored@example.invalid'});
 assert.equal(calls.length,1);
 assert.equal(calls[0].subject,'[CRM TEST] Hello Rae');
 assert.equal(calls[0].expectedRecipient,'qa@example.invalid');
 assert.equal(calls[0].category,'marketing');
 await assert.rejects(send(),/already requested/);
 f.contact('duplicate',null,'qa@example.invalid');
 assert.match(preview().blocked,/unique/);
 assert.throws(()=>preview({email:'qa@example.invalid'}),/More than one/);
 f.db.exec("DELETE FROM contacts WHERE id='duplicate'");
 recordMarketingPermission(f.db,'qa',false,'Synthetic withdrawal');
 await assert.rejects(send({requestId:'12345678-4321-4321-8123-123456789abd'}));
 assert.equal(calls.length,1);
 assert.equal(f.enroll().length,0);
});

test('contact creation commits explicit email permission before workflow processing',t=>{
 const f=fixture(t),db=f.db;migrateContacts(db);f.enable();
 f.publish(f.save([{type:'send_email',templateId:f.template('marketing').id}]));
 const email='optin@example.invalid',data={firstName:'Test',email,phone:'+447000000000'};
 const emailConsent={address:email,permitted:true,evidence:'Synthetic signup form today'};
 assert.throws(()=>saveContact(db,{...data,emailConsent:{...emailConsent,evidence:' '}}),/how and when/);
 assert.equal(db.prepare('SELECT count(*) n FROM contacts').get().n,0);
 const c=saveContact(db,{...data,emailConsent});f.drain();
 assert.equal(db.prepare('SELECT state FROM crm_automation_jobs').get().state,'pending');
 assert.equal(communicationAllowed(db,c.id,'sms','marketing'),false);
 const updated=saveContact(db,{...data,id:c.id,revision:c.revision,company:'Updated'});
 assert.equal(communicationAllowed(db,c.id,'email','marketing'),true);
 saveContact(db,{...data,id:c.id,revision:updated.revision,emailConsent:{...emailConsent,permitted:false,evidence:'Synthetic withdrawal'}});
 assert.equal(communicationAllowed(db,c.id,'email','marketing'),false);
 assert.deepEqual(db.prepare('SELECT permitted FROM marketing_permission_audit ORDER BY id').all().map(r=>r.permitted),[1,0]);
});
test('unknown stays restricted and later consent does not replay a creation trigger',t=>{
 const f=fixture(t),db=f.db;migrateContacts(db);f.enable();
 f.publish(f.save([{type:'send_email',templateId:f.template('marketing').id}]));
 const email='unknown@example.invalid',data={firstName:'Test',email};
 const c=saveContact(db,data);f.drain();
 assert.equal(communicationAllowed(db,c.id,'email','marketing'),false);
 const edit={...data,id:c.id,revision:c.revision,emailConsent:{address:email,permitted:true,evidence:'Synthetic form today'}};
 assert.throws(()=>saveContact(db,{...edit,email:'new@example.invalid'}),/current email/);
 saveContact(db,edit);f.drain();
 assert.equal(communicationAllowed(db,c.id,'email','marketing'),true);
 assert.equal(db.prepare('SELECT count(*) n FROM crm_automation_jobs').get().n,0);
});

test('automatic graph emails recheck opt-in, including transactional templates, and never release old holds',async t=>{
 const f=fixture(t),db=f.db;f.enable();
 f.publish(f.save([{type:'send_email',templateId:f.template().id}]));
 for(const id of ['unknown','withdraw','legacy','allowed']){
  f.contact(id);
  if(id!=='unknown')recordMarketingPermission(db,id,true,'Synthetic signup');
 }
 f.drain();
 assert.equal(db.prepare('SELECT count(*) n FROM crm_automation_jobs').get().n,3);
 db.prepare("UPDATE crm_automation_jobs SET state='held',approved_at=NULL WHERE contact_id='legacy'").run();
 recordMarketingPermission(db,'withdraw',false,'Synthetic withdrawal');
 const calls=[],opts={enabled:true,mail:{send:async m=>calls.push(m.contactId)},approvedMailbox:'owner@example.invalid',mailbox:()=> 'owner@example.invalid',clock:f.now};
 for(let i=0;i<2;i++){await runCrmAutomation(db,opts);f.drain()}
 assert.deepEqual(calls,['allowed']);
 const state=id=>db.prepare('SELECT state FROM crm_automation_jobs WHERE contact_id=?').get(id).state;
 assert.equal(state('legacy'),'held');assert.equal(state('withdraw'),'cancelled');
});

test('source DND covers permanent and observed channel restrictions independently of local controls',t=>{
 const f=fixture(t);f.contact();
 const apply=archive=>f.db.prepare("UPDATE contacts SET archive=? WHERE id='qa'").run(JSON.stringify(archive));
 apply({observedRestrictions:{email:true,textMessages:false}});
 setPreferences(f.db,'qa',{global:false,email:false,sms:false});
 assert.equal(communicationAllowed(f.db,'qa','email'),false);
 assert.equal(communicationAllowed(f.db,'qa','sms'),true);
 apply({dndSettings:{Email:{status:'permanent'},SMS:{status:'inactive'}}});
 assert.equal(communicationAllowed(f.db,'qa','email'),false);
 assert.equal(communicationAllowed(f.db,'qa','sms'),true);
 apply({observedRestrictions:{global:true,email:false,textMessages:false}});
 for(const channel of ['email','sms'])assert.equal(communicationAllowed(f.db,'qa',channel),false);
 apply({dndSettings:{Email:{status:'unknown'},SMS:true}});
 for(const channel of ['email','sms'])assert.equal(communicationAllowed(f.db,'qa',channel),false);
});
