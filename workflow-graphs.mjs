import {canonicalTag,tagsEqual,contactArchived} from './contact-management.mjs';
import {moveOpportunityInTransaction} from './growth.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {atomic} from './store.mjs';
import {enqueue} from './native-outbox.mjs';
import {audit,templateVersion,renderTemplate,sampleContext} from './marketing-automation.mjs';
import {preferences,setPreferences,communicationAllowed} from './communication-policy.mjs';
const fail=m=>{throw Error(m)};
const txt=(v,n)=>typeof v==='string'&&v.trim()&&v.trim().length<=n?v.trim():fail('Invalid text');
const minute=60000, stages=['new','qualified','consultation','proposal','won','lost'];
const hash=v=>createHash('sha256').update(v).digest('hex');
const labels={
 'email.received':'Incoming email (linked Gmail threads)','customer.replied':'Customer reply (linked Gmail threads)','contact.created':'Contact created','contact.updated':'Contact updated','contact.tags_changed':'Tags changed','contact.tag_added':'Tag added','contact.tag_removed':'Tag removed','contact.dnd_changed':'DND changed',
 'appointment.confirmed':'Appointment booked','appointment.rescheduled':'Appointment rescheduled','appointment.released':'Appointment cancelled',
 'opportunity.created':'Opportunity created','opportunity.stage_changed':'Opportunity stage changed',
 'invoice.created':'Invoice draft created','invoice.opened':'Invoice opened','invoice.closed':'Invoice closed','payment.succeeded':'Payment successful',
 'subscription.created':'Subscription draft created','subscription.activated':'Subscription activated','subscription.cancelled':'Subscription cancelled',
};
const unavailable={'form.submitted':'Form submitted','payment.failed':'Payment declined','subscription.renewed':'Subscription renewed','workflow.scheduled':'Scheduled event'};
export const triggerRegistry=Object.entries({...labels,...unavailable}).map(([id,label])=>({id,label,available:Object.hasOwn(labels,id),config:id.startsWith('opportunity.')?{stage:stages}:{},reason:Object.hasOwn(unavailable,id)?'Producer or contact mapping not verified':null}));
export const actionRegistry=[
 ['send_email','Send email · automatic with consent'],['add_tag','Add tag'],['remove_tag','Remove tag'],['update_contact','Update contact name'],['wait','Wait'],['condition','If tag exists'],['enable_dnd','Enable DND'],['remove_from_workflow','Remove from this workflow'],['move_stage','Change opportunity stage'],['send_sms','Send SMS']
].map(([id,label])=>({id,label,available:id!=='send_sms'}));
const clock="CAST(unixepoch('subsec')*1000 AS INTEGER)";
export function migrateGraphs(db){
 db.exec(`
 CREATE TABLE IF NOT EXISTS workflow_folders(id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE UNIQUE,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS workflow_graphs(id TEXT PRIMARY KEY,name TEXT NOT NULL,folder_id TEXT REFERENCES workflow_folders(id),description TEXT NOT NULL,revision INTEGER NOT NULL,draft TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('draft','active','paused','archived')),published_version INTEGER,active_after INTEGER,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS workflow_versions(workflow_id TEXT NOT NULL REFERENCES workflow_graphs(id),version INTEGER NOT NULL,definition TEXT NOT NULL,published_at INTEGER NOT NULL,PRIMARY KEY(workflow_id,version));
 CREATE TABLE IF NOT EXISTS workflow_enrolments(id TEXT PRIMARY KEY,workflow_id TEXT NOT NULL,version INTEGER NOT NULL,contact_id TEXT NOT NULL REFERENCES contacts(id),event_id TEXT NOT NULL REFERENCES native_outbox(id),cursor INTEGER NOT NULL,state TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,job_id TEXT,FOREIGN KEY(workflow_id,version) REFERENCES workflow_versions(workflow_id,version),UNIQUE(workflow_id,contact_id,version));
 CREATE TABLE IF NOT EXISTS workflow_logs(id INTEGER PRIMARY KEY,enrolment_id TEXT NOT NULL REFERENCES workflow_enrolments(id),at INTEGER NOT NULL,step INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS workflow_settings(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),active_after INTEGER NOT NULL,updated_at INTEGER NOT NULL);
 INSERT OR IGNORE INTO workflow_settings VALUES(1,0,0,0);
 CREATE TABLE IF NOT EXISTS workflow_mutation_guard(id INTEGER PRIMARY KEY CHECK(id=1));
 CREATE TABLE IF NOT EXISTS workflow_generated_events(id TEXT PRIMARY KEY REFERENCES native_outbox(id));
 CREATE TRIGGER IF NOT EXISTS workflow_tag_changed AFTER UPDATE OF tags ON contacts WHEN OLD.tags IS NOT NEW.tags BEGIN
 INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data) VALUES(lower(hex(randomblob(16))),'contact.tags_changed','contacts',NEW.id,${clock},lower(hex(randomblob(16))),'{}'); END;
 CREATE TRIGGER IF NOT EXISTS workflow_dnd_changed AFTER INSERT ON contact_preference_audit BEGIN
 INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data) VALUES(lower(hex(randomblob(16))),'contact.dnd_changed','contacts',NEW.contact_id,NEW.at,lower(hex(randomblob(16))),'{}'); END;
 CREATE TRIGGER IF NOT EXISTS workflow_incoming_email AFTER INSERT ON conversation_email_links
 WHEN NEW.mailbox IS NOT NULL AND NEW.gmail_id IS NOT NULL AND EXISTS(SELECT 1 FROM conversation_messages m WHERE m.id=NEW.message_id AND m.direction='inbound' AND m.status='received') BEGIN
 INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data)
 SELECT lower(hex(randomblob(16))),'email.received','conversations',c.contact_id,m.sent_at,lower(hex(randomblob(16))),'{}' FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=NEW.message_id;
 INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data)
 SELECT lower(hex(randomblob(16))),'customer.replied','conversations',c.contact_id,m.sent_at,lower(hex(randomblob(16))),'{}' FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.id=NEW.message_id AND EXISTS(SELECT 1 FROM conversation_email_links l JOIN conversation_messages o ON o.id=l.message_id WHERE l.mailbox=NEW.mailbox AND l.gmail_thread=NEW.gmail_thread AND o.direction='outbound' AND o.conversation_id=m.conversation_id AND o.sent_at<m.sent_at);
 END;
 CREATE TRIGGER IF NOT EXISTS workflow_generated AFTER INSERT ON native_outbox WHEN EXISTS(SELECT 1 FROM workflow_mutation_guard) AND NEW.type<>'workflow.continue' BEGIN
 INSERT INTO workflow_generated_events VALUES(NEW.id); END;`);
 if(!db.prepare('PRAGMA table_info(crm_automation_jobs)').all().some(c=>c.name==='graph_enrolment_id'))db.exec('ALTER TABLE crm_automation_jobs ADD COLUMN graph_enrolment_id TEXT REFERENCES workflow_enrolments(id)');
 db.exec(`CREATE TRIGGER IF NOT EXISTS workflow_job_wakeup AFTER UPDATE OF state ON crm_automation_jobs
 WHEN NEW.graph_enrolment_id IS NOT NULL AND NEW.state IN ('sent','cancelled','failed') AND NEW.state<>OLD.state BEGIN
 INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data) VALUES(lower(hex(randomblob(16))),'workflow.continue','workflow',NEW.graph_enrolment_id,${clock},lower(hex(randomblob(16))),'{}'); END;
 CREATE INDEX IF NOT EXISTS workflow_enrolment_state ON workflow_enrolments(workflow_id,state);
 CREATE INDEX IF NOT EXISTS workflow_log_enrolment ON workflow_logs(enrolment_id,id);`);
}
function validate(db,d,publish=false){
 if(!d||!labels[d.trigger]||!Array.isArray(d.actions)||d.actions.length>30||publish&&!d.actions.length)fail('Choose a supported trigger and up to 30 actions');
 if(d.stage&&(!d.trigger.startsWith('opportunity.')||!stages.includes(d.stage)))fail('Invalid trigger stage');
 const actions=d.actions.map((a,i)=>{
  if(!a||!actionRegistry.find(x=>x.id===a.type&&x.available))fail('Unsupported action');
  switch(a.type){
   case 'send_email':{const t=templateVersion(db,a.templateId,publish?null:a.templateVersion);if(/\{\{\s*(amount|reference|due|paid|cycle|payment_link|portal_link)\s*\}\}/.test(t.subject+t.body))fail('Choose a non-billing template');return {type:a.type,templateId:t.id,templateVersion:t.version}}
   case 'add_tag':case 'remove_tag':return {type:a.type,value:txt(a.value,100)};
   case 'update_contact':return {type:a.type,value:txt(a.value,120)};
   case 'wait':if(!Number.isSafeInteger(a.minutes)||a.minutes<1||a.minutes>129600)fail('Invalid wait: 1 minute to 90 days');return {type:a.type,minutes:a.minutes};
   case 'condition':if(!Number.isSafeInteger(a.ifFalse)||a.ifFalse<=i||a.ifFalse>d.actions.length)fail('Branch must point forwards or to end');return {type:a.type,value:txt(a.value,100),ifFalse:a.ifFalse};
   case 'move_stage':if(!stages.includes(a.stage)||!d.trigger.startsWith('opportunity.')||a.stage==='lost'||i!==d.actions.length-1)fail('Stage action must be last, with an opportunity trigger and non-lost target');return {type:a.type,stage:a.stage};
   case 'enable_dnd':if(!['global','email','sms'].includes(a.channel))fail('Invalid DND channel');return {type:a.type,channel:a.channel};
   default:return {type:a.type};
  }
 });
 return {trigger:d.trigger,stage:d.stage||null,actions};
}
const get=(db,id)=>db.prepare('SELECT * FROM workflow_graphs WHERE id=?').get(id);
const seq=db=>db.prepare('SELECT coalesce(max(rowid),0) n FROM native_outbox').get().n;
function checked(db,input){const w=get(db,input.id);if(!w||w.revision!==input.revision||w.status==='archived')fail('Workflow changed or archived; refresh');return w}
function log(db,e,state,reason,at){db.prepare('INSERT INTO workflow_logs(enrolment_id,at,step,state,reason) VALUES(?,?,?,?,?)').run(e.id,at,e.cursor,state,reason)}
function stop(db,e,state,reason,at){
 db.prepare('UPDATE workflow_enrolments SET state=?,updated_at=? WHERE id=?').run(state,at,e.id);log(db,e,state,reason,at);
 if(e.job_id)db.prepare("UPDATE crm_automation_jobs SET state='cancelled',reason=? WHERE id=? AND state IN('held','pending')").run(reason,e.job_id);
}
function cancel(db,id,at){for(const e of db.prepare("SELECT * FROM workflow_enrolments WHERE workflow_id=? AND state IN('running','waiting','waiting_email')").all(id))stop(db,e,'cancelled','Workflow disabled or version replaced',at)}
export function saveGraph(db,input,at=Date.now()){
 const name=txt(input.name,120),description=String(input.description||'').slice(0,500),definition=validate(db,input.definition);
 return atomic(db,()=>{
 const w=input.id?checked(db,input):null,id=w?.id||randomUUID(),folder=input.folderId||null;
 if(folder&&!db.prepare('SELECT 1 FROM workflow_folders WHERE id=?').get(folder))fail('Folder not found');
 if(w)db.prepare('UPDATE workflow_graphs SET name=?,description=?,folder_id=?,draft=?,revision=revision+1,updated_at=? WHERE id=?').run(name,description,folder,JSON.stringify(definition),at,id);
 else{
 db.prepare("INSERT INTO workflow_graphs VALUES(?,?,?,?,1,?,'draft',NULL,NULL,?,?)").run(id,name,folder,description,JSON.stringify(definition),at,at);
 // Existing sender queue references automation_definitions; this inert archived adapter can never enrol legacy jobs.
 db.prepare("INSERT INTO automation_definitions(id,name,trigger,status,action,condition_kind,min_amount,created_at,updated_at) VALUES(?,?,'workflow.graph','archived','send_email','any',0,?,?)").run(id,name,at,at);
 }return get(db,id);
 });
}
function testRecipient(db,target){
 if(!target)return {name:sampleContext.name,tags:[],reason:'Sample contact. Preview only.'};
 const fields='SELECT id,name,email,tags FROM contacts WHERE ';
 let c;
 if(target.id){
  c=db.prepare(fields+'id=?').get(txt(target.id,256));
  if(!c||contactArchived(db,c.id))fail('Choose an active contact.');
 }else{
  const email=txt(target.email,254).toLowerCase();
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))fail('Enter a valid email address.');
  const matches=db.prepare(fields+'lower(trim(email))=? LIMIT 2').all(email);
  if(matches.length>1)fail('More than one contact uses this email. Search by name to preview.');
  if(!matches.length)return {email,name:target.name?txt(target.name,120):'there',tags:[],reason:'No CRM match. Preview only. No contact created.'};
  c=matches[0];
  if(contactArchived(db,c.id))fail('Choose an active contact.');
 }
 const tags=JSON.parse(c.tags);
 if(!Array.isArray(tags))fail('Invalid contact tags.');
 const email=(c.email||'').trim().toLowerCase();
 let reason='';
 if(!email||db.prepare('SELECT count(*) n FROM contacts WHERE lower(trim(email))=?').get(email).n!==1)
  reason='A unique contact email is required to send.';
 else if(!communicationAllowed(db,c.id,'email','marketing',email))
  reason='Sending blocked by contact restrictions or missing email permission.';
 return {id:c.id,name:c.name,email,tags,reason};
}

// Recompute the selected path and message on confirmation. Never trust client content.
export async function sendGraphTest(db,input,{enabled,mail}){
 if(!enabled||!mail?.mailbox())fail('Workflow test delivery is disabled.');
 if(input.confirmation!=='SEND TEST'||typeof input.requestId!=='string'||!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.requestId))fail('Confirm this email test.');
 const r=graphOperation(db,{...input,operation:'test'});
 const step=r.steps.find(s=>s.step===input.step);
 if(!step?.preview||!step.fingerprint||input.fingerprint!==step.fingerprint)
  fail('Recipient, permissions or message changed. Preview again.');
 const requestId='workflow-test:'+input.requestId;
 const job={key:requestId,type:'workflow_test'};
 if(db.prepare('SELECT 1 FROM native_automation_audit WHERE job_key=?').get(requestId))fail('Test already requested. Check delivery history.');
 audit(db,job,'pending','Single workflow test confirmed');
 try{
  await mail.send({requestId,contactId:r.recipient.id,expectedRecipient:r.recipient.email,
   expectedMailbox:mail.mailbox(),category:'marketing',sendId:null,
   subject:'[CRM TEST] '+step.preview.subject,body:step.preview.body});
  audit(db,job,'sent','Workflow test accepted by SMTP');
  return {accepted:true};
 }catch(e){
  audit(db,job,'uncertain','Workflow test failed or unconfirmed');
  throw Error('Delivery unconfirmed. Check email history before retrying.');
 }
}
export function graphOperation(db,input,at=Date.now()){
 if(input.operation==='folder'){const id=randomUUID();db.prepare('INSERT INTO workflow_folders VALUES(?,?,?)').run(id,txt(input.name,100),at);return {id}}
 if(input.operation==='save')return saveGraph(db,input,at);
 if(input.operation==='duplicate'){const w=checked(db,input);return saveGraph(db,{name:(w.name+' (copy)').slice(0,120),description:w.description,folderId:w.folder_id,definition:JSON.parse(w.draft)},at)}
 if(input.operation==='blueprint'){
 const w=db.prepare("SELECT * FROM automation_definitions WHERE id=? AND crm_timing IS NOT NULL").get(input.id);
 if(!w)fail('Only verified native CRM blueprints can be converted');
 const trigger={'appointment.booked':'appointment.confirmed','appointment.cancelled':'appointment.released'}[w.trigger]||w.trigger;
 if(w.crm_action!=='send_email'||w.crm_timing==='before_appointment')fail('Keep this blueprint in the existing automation workspace');
 const actions=[];if(w.delay_seconds)actions.push({type:'wait',minutes:w.delay_seconds/60});actions.push({type:'send_email',templateId:w.template_id});
 return saveGraph(db,{name:(w.name+' (copy)').slice(0,120),description:w.description,definition:{trigger,stage:w.crm_stage,actions}},at);
 }
 if(input.operation==='test'){
 const saved=input.id || input.definition===undefined ? checked(db,input) : null;
 const d=validate(db,input.definition===undefined?JSON.parse(saved.draft):input.definition);
 const {tags,...recipient}=testRecipient(db,input.target);
 const steps=[];let name=recipient.name,delay=0,blocked=recipient.reason;
 for(let i=0;i<d.actions.length;){const a=d.actions[i],result={type:a.type,step:i+1};steps.push(result);i++;
 const tagIndex=()=>tags.findIndex(t=>tagsEqual(db,t,a.value));
 if(a.type==='add_tag'){if(tagIndex()<0)tags.push(canonicalTag(db,a.value))}
 else if(a.type==='remove_tag'){const index=tagIndex();if(index>=0)tags.splice(index,1)}
 else if(a.type==='update_contact')name=a.value;
 else if(a.type==='condition'){result.matched=tagIndex()>=0;if(!result.matched)i=a.ifFalse}
 else if(a.type==='wait'){delay+=a.minutes;result.elapsedMinutes=delay}
 else if(a.type==='enable_dnd'&&a.channel!=='sms')blocked='This workflow step follows an email restriction.';
 else if(a.type==='send_email'){
  const template=templateVersion(db,a.templateId,a.templateVersion);
  result.preview=renderTemplate(template,{...(input.target?{service:'Fenn Digital services'}:sampleContext),name});
  if(template.archived)result.blocked='Archived templates are preview only.';
  else if(blocked)result.blocked=blocked;
  else result.fingerprint=hash(JSON.stringify([recipient.id,recipient.email,result.step,result.preview]));
 }
 else if(a.type==='remove_from_workflow')break;
 }
 return {synthetic:true,delivery:false,recipient,steps,delayMinutes:delay};
 }
 return atomic(db,()=>{
 if(input.operation==='settings'){
 if(typeof input.enabled!=='boolean'||input.confirmation!==(input.enabled?'ENABLE WORKFLOWS':'PAUSE WORKFLOWS'))fail('Explicit settings confirmation required');
 db.prepare('UPDATE workflow_settings SET enabled=?,active_after=?,updated_at=? WHERE id=1').run(+input.enabled,seq(db),at);
 if(!input.enabled)for(const w of db.prepare("SELECT id FROM workflow_graphs WHERE status='active'").all())cancel(db,w.id,at);
 return {enabled:input.enabled};
 }
 const w=checked(db,input);
 if(input.operation==='publish'){
 if(input.confirmation!=='PUBLISH')fail('Explicit publishing confirmation required');
 const d=validate(db,JSON.parse(w.draft),true),v=(w.published_version||0)+1;
 cancel(db,w.id,at);db.prepare('INSERT INTO workflow_versions VALUES(?,?,?,?)').run(w.id,v,JSON.stringify(d),at);
 db.prepare("UPDATE workflow_graphs SET status='active',published_version=?,active_after=?,revision=revision+1,updated_at=? WHERE id=?").run(v,seq(db),at,w.id);
 }else if(['pause','archive'].includes(input.operation)){
 cancel(db,w.id,at);db.prepare('UPDATE workflow_graphs SET status=?,revision=revision+1,updated_at=? WHERE id=?').run(input.operation==='pause'?'paused':'archived',at,w.id);
 }else fail('Unknown workflow operation');
 return get(db,w.id);
 });
}
export function graphWorkspace(db,id){
 const settings=db.prepare('SELECT * FROM workflow_settings WHERE id=1').get(),folders=db.prepare('SELECT * FROM workflow_folders ORDER BY name').all();
 const rows=db.prepare(`SELECT w.*, (SELECT count(*) FROM workflow_enrolments e WHERE e.workflow_id=w.id) total,
 (SELECT count(*) FROM workflow_enrolments e WHERE e.workflow_id=w.id AND e.state IN('running','waiting','waiting_email')) active,
 (SELECT count(*) FROM workflow_enrolments e WHERE e.workflow_id=w.id AND e.state='completed') completed,
 (SELECT count(*) FROM workflow_enrolments e WHERE e.workflow_id=w.id AND e.state='failed') failed FROM workflow_graphs w ORDER BY updated_at DESC,id`).all();
 const blueprints=db.prepare("SELECT id,name FROM automation_definitions WHERE crm_timing IS NOT NULL AND crm_action='send_email' AND crm_timing<>'before_appointment'").all();
 const enrolments=id?db.prepare('SELECT id,contact_id,version,cursor,state,created_at,updated_at FROM workflow_enrolments WHERE workflow_id=? ORDER BY updated_at DESC LIMIT 200').all(id):[];
 const logs=id?db.prepare('SELECT l.* FROM workflow_logs l JOIN workflow_enrolments e ON e.id=l.enrolment_id WHERE e.workflow_id=? ORDER BY l.id DESC LIMIT 300').all(id):[];
 return {settings,folders,workflows:rows,triggers:triggerRegistry,actions:actionRegistry,blueprints,enrolments,logs};
}
function resolve(db,event){
 if(event.eventType.startsWith('contact.')||['email.received','customer.replied'].includes(event.eventType)){
 const c=db.prepare('SELECT id,source_id FROM contacts WHERE id=?').get(event.recordId);
 return c&&!contactArchived(db,c.id)&&!(event.eventType==='contact.created'&&c.source_id!==null)?c.id:null;
 }
 if(event.eventType.startsWith('appointment.')){
 const b=db.prepare('SELECT * FROM bookings WHERE id=?').get(event.recordId);
 return b&&b.state===(event.eventType==='appointment.released'?'released':'confirmed')?b.contact_id:null;
 }
 if(event.eventType.startsWith('opportunity.')){
 const o=db.prepare('SELECT * FROM opportunities WHERE id=?').get(event.recordId);
 return o&&o.version===event.data.version&&o.stage===event.data.stage?o.contact_id:null;
 }
 const r=db.prepare("SELECT contact_id FROM stripe_billing_records WHERE id=? AND mode='live'").get(event.recordId);return r?.contact_id||null;
}
function queue(db,id,at,due=at){
 const eventId=randomUUID();enqueue(db,{eventId,eventType:'workflow.continue',schemaVersion:1,sourceModule:'workflow',recordId:id,createdAt:at,correlationId:id,data:{}});
 db.prepare('UPDATE native_outbox SET next_at=? WHERE id=?').run(due,eventId);
}
function sourceStillValid(db,e,at){
 if(contactArchived(db,e.contact_id))return false;
 const r=db.prepare('SELECT * FROM native_outbox WHERE id=?').get(e.event_id);
 if(!r)return false;
 if(r.type.startsWith('appointment.')){const b=db.prepare('SELECT * FROM bookings WHERE id=?').get(r.record_id);return !!b&&b.contact_id===e.contact_id&&b.state===(r.type==='appointment.released'?'released':'confirmed')&&(r.type==='appointment.released'||b.starts>at)&&!db.prepare("SELECT 1 FROM native_outbox WHERE record_id=? AND source='bookings' AND rowid>(SELECT rowid FROM native_outbox WHERE id=?) AND type IN('appointment.released','appointment.rescheduled','appointment.confirmed')").get(r.record_id,r.id)}
 if(r.source==='billing'){
 const b=db.prepare("SELECT contact_id,status FROM stripe_billing_records WHERE id=? AND mode='live'").get(r.record_id);
 const states={'invoice.created':['local_draft'],'invoice.opened':['open'],'invoice.closed':['void','uncollectible'],'payment.succeeded':['paid'],'subscription.created':['local_draft'],'subscription.activated':['active'],'subscription.cancelled':['canceled']};
 return b?.contact_id===e.contact_id&&states[r.type]?.includes(b.status);
 }
 if(r.type.startsWith('opportunity.'))return resolve(db,{eventType:r.type,recordId:r.record_id,data:JSON.parse(r.data)})===e.contact_id;
 return true;
}
function eligible(db,e,at){const w=get(db,e.workflow_id);return !!w&&w.status==='active'&&w.published_version===e.version&&db.prepare('SELECT enabled FROM workflow_settings WHERE id=1').get().enabled===1&&sourceStillValid(db,e,at)}
export function graphJobEligible(db,j,at){
 const e=db.prepare('SELECT * FROM workflow_enrolments WHERE id=?').get(j.graph_enrolment_id);
 // A transactional template in a published graph must also pass explicit opt-in.
 // Legacy held jobs remain subject to their existing manual approval path.
 if(j.state!=='held'&&!communicationAllowed(db,j.contact_id,'email','marketing'))return null;
 return e?.state==='waiting_email'&&e.job_id===j.id&&eligible(db,e,at)?{contactId:e.contact_id}:null;
}
function enrol(db,event,_job,at){
 if(db.prepare('SELECT 1 FROM workflow_generated_events WHERE id=?').get(event.eventId))return;
 const s=db.prepare('SELECT * FROM workflow_settings WHERE id=1').get(),row=db.prepare('SELECT rowid n FROM native_outbox WHERE id=?').get(event.eventId);
 if(!s.enabled||row.n<=s.active_after||event.createdAt<s.updated_at&&['email.received','customer.replied'].includes(event.eventType))return;
 const contact=resolve(db,event);if(!contact)return;
 for(const w of db.prepare("SELECT * FROM workflow_graphs WHERE status='active' AND active_after<? LIMIT 500").all(row.n)){
 const v=db.prepare('SELECT * FROM workflow_versions WHERE workflow_id=? AND version=?').get(w.id,w.published_version),d=JSON.parse(v.definition);
 if(['email.received','customer.replied'].includes(event.eventType)&&event.createdAt<v.published_at)continue;
 if(d.trigger!==event.eventType||d.stage&&d.stage!==event.data.stage)continue;
 const id=randomUUID(),e={id,cursor:0};if(db.prepare("INSERT OR IGNORE INTO workflow_enrolments VALUES(?,?,?,?,?,0,'running',?,?,NULL)").run(id,w.id,w.published_version,contact,event.eventId,at,at).changes){log(db,e,'enrolled','New event accepted',at);queue(db,id,at)}
 }
}
function advance(db,e,cursor,at,due=at){
 db.prepare("UPDATE workflow_enrolments SET cursor=?,state=?,job_id=NULL,updated_at=? WHERE id=?").run(cursor,due>at?'waiting':'running',at,e.id);queue(db,e.id,at,due);
}
function step(db,event,_job,at){
 const e=db.prepare('SELECT * FROM workflow_enrolments WHERE id=?').get(event.recordId);if(!e||!['running','waiting','waiting_email'].includes(e.state))return;
 if(!eligible(db,e,at)){stop(db,e,'cancelled','Workflow or source no longer valid',at);return}
 const d=JSON.parse(db.prepare('SELECT definition FROM workflow_versions WHERE workflow_id=? AND version=?').get(e.workflow_id,e.version).definition);
 if(e.state==='waiting_email'){
 const j=db.prepare('SELECT state FROM crm_automation_jobs WHERE id=?').get(e.job_id);
 if(j.state==='sent'){log(db,e,'sent','Email confirmed',at);advance(db,e,e.cursor+1,at)}
 else if(['cancelled','failed'].includes(j.state))stop(db,e,j.state,'Email not delivered',at);
 return;
 }
 const a=d.actions[e.cursor];if(!a){stop(db,e,'completed','Workflow finished',at);return}
 const c=db.prepare('SELECT * FROM contacts WHERE id=?').get(e.contact_id);if(!c){stop(db,e,'cancelled','Contact unavailable',at);return}
 if(a.type==='send_email'){
 const t=templateVersion(db,a.templateId,a.templateVersion),email=c.email.trim().toLowerCase();
 if(!communicationAllowed(db,c.id,'email','marketing')||db.prepare('SELECT count(*) n FROM contacts WHERE lower(trim(email))=?').get(email).n!==1){stop(db,e,'cancelled','Recipient or consent unavailable',at);return}
 const rendered=renderTemplate(t,{name:c.name,service:'Fenn Digital services'}),id=randomUUID();
 db.prepare(`INSERT INTO crm_automation_jobs(id,workflow_id,workflow_version,event_id,trigger,business_key,contact_id,template_id,template_version,category,recipient_hash,subject,body,due_at,next_at,state,approved_at,graph_enrolment_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(id,e.workflow_id,e.version,event.eventId,d.trigger,'graph:'+e.id+':'+e.cursor,c.id,t.id,t.version,t.kind,hash(email),rendered.subject,rendered.body,at,at,at,e.id);
 db.prepare("UPDATE workflow_enrolments SET state='waiting_email',job_id=?,updated_at=? WHERE id=?").run(id,at,e.id);log(db,e,'queued','Automatic email queued under published workflow',at);return;
 }
 if(a.type==='remove_from_workflow'){stop(db,e,'cancelled','Removed by workflow',at);return}
 if(a.type==='wait'){log(db,e,'waiting','Delay scheduled',at);advance(db,e,e.cursor+1,at,at+a.minutes*minute);return}
 const tags=JSON.parse(c.tags);if(!Array.isArray(tags))fail('Invalid contact tags');
 if(a.type==='condition'){const yes=tags.some(t=>tagsEqual(db,t,a.value));log(db,e,'condition',yes?'Matched':'Not matched',at);advance(db,e,yes?e.cursor+1:a.ifFalse,at);return}
 db.prepare('INSERT INTO workflow_mutation_guard VALUES(1)').run();
 try{
 if(a.type==='add_tag'||a.type==='remove_tag'){const next=a.type==='add_tag'?(tags.some(t=>tagsEqual(db,t,a.value))?tags:[...tags,canonicalTag(db,a.value)]):tags.filter(t=>!tagsEqual(db,t,a.value));if(JSON.stringify(tags)!==JSON.stringify(next))db.prepare('UPDATE contacts SET tags=? WHERE id=?').run(JSON.stringify(next),c.id)}
 else if(a.type==='update_contact')db.prepare('UPDATE contacts SET name=? WHERE id=?').run(a.value,c.id);
 else if(a.type==='move_stage'){const r=db.prepare('SELECT record_id FROM native_outbox WHERE id=?').get(e.event_id);const o=db.prepare('SELECT id,version FROM opportunities WHERE id=? AND contact_id=?').get(r.record_id,c.id);if(!o)fail('Opportunity unavailable');moveOpportunityInTransaction(db,{id:o.id,expectedVersion:o.version,stage:a.stage},at)}
 else if(a.type==='enable_dnd'){const p=preferences(db,c.id);setPreferences(db,c.id,{...p,[a.channel]:true},'workflow',at)}
 else fail('Unsupported action');
 }finally{db.prepare('DELETE FROM workflow_mutation_guard').run()}
 log(db,e,'executed',a.type,at);if(a.type==='move_stage')stop(db,e,'completed','Workflow finished',at);else advance(db,e,e.cursor+1,at);
}
export function graphHandlers(legacy){const map=new Map(legacy);for(const type of Object.keys(labels)){const old=map.get(type);map.set(type,(db,e,key,at)=>{if(old)old(db,e,key,at);enrol(db,e,key,at)})}map.set('workflow.continue',step);return map}
export function reconcileGraphFailures(db,at=Date.now()){
 // The existing outbox owns retries; surface exhausted continuations as enrolment failures.
 atomic(db,()=>{for(const e of db.prepare("SELECT e.* FROM workflow_enrolments e WHERE e.state IN('running','waiting','waiting_email') AND EXISTS(SELECT 1 FROM native_outbox n WHERE n.record_id=e.id AND n.type='workflow.continue' AND n.status='failed') AND NOT EXISTS(SELECT 1 FROM native_outbox n WHERE n.record_id=e.id AND n.type='workflow.continue' AND n.status IN('pending','processing'))").all())stop(db,e,'failed','Native event retries exhausted',at)});
}
