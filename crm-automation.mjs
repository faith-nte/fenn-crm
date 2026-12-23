// Native non-billing dispatch. Existing Stripe and appointment notification workers
// remain authoritative for their standard notifications; no provider calls by default.
import {randomUUID,createHash} from 'node:crypto';
import {atomic} from './store.mjs';
import {templateVersion,renderTemplate,sampleContext,audit} from './marketing-automation.mjs';
const MIN=60000, DAY=86400000;
export const crmTriggers=['contact.created','opportunity.created','opportunity.stage_changed','appointment.booked','appointment.rescheduled','appointment.cancelled'];
const stages=['new','qualified','consultation','proposal','won','lost'];
const text=(v,n)=>typeof v==='string'&&v.trim()&&v.length<=n?v.trim():(()=>{throw Error('Invalid automation text')})();
const hash=v=>createHash('sha256').update(v).digest('hex');
const address=v=>String(v??'').trim().toLowerCase();
const validEmail=v=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const aliases='*,revision AS version,crm_stage AS stage,crm_timing AS timing,delay_seconds*1000 AS offset_ms,activated_at AS active_at,crm_active_after_rowid AS active_after_rowid';
const get=(db,id)=>db.prepare('SELECT '+aliases+' FROM automation_definitions WHERE id=? AND crm_timing IS NOT NULL').get(id);
const nowSql="CAST(unixepoch('subsec')*1000 AS INTEGER)";
export function migrateCrmAutomation(db){
 db.exec(` CREATE TABLE IF NOT EXISTS crm_automation_jobs(
 id TEXT PRIMARY KEY,workflow_id TEXT NOT NULL REFERENCES automation_definitions(id),
 workflow_version INTEGER NOT NULL,event_id TEXT NOT NULL REFERENCES growth_outbox(id),trigger TEXT NOT NULL,
 contact_id TEXT,booking_id TEXT,booking_starts INTEGER,opportunity_id TEXT,opportunity_version INTEGER,
 template_id TEXT,template_version INTEGER,category TEXT,recipient_hash TEXT,subject TEXT,body TEXT,
 due_at INTEGER NOT NULL,next_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL CHECK(state IN ('held','pending','sending','sent','review','cancelled','failed')),
 reason TEXT,approved_at INTEGER, UNIQUE(workflow_id,event_id));
 CREATE INDEX IF NOT EXISTS crm_automation_ready ON crm_automation_jobs(state,next_at);
 -- Capture only newly committed native records, never import historical contacts.
 CREATE TRIGGER IF NOT EXISTS crm_contact_created AFTER INSERT ON contacts WHEN NEW.source_id IS NULL BEGIN
 INSERT INTO growth_outbox(id,event_type,aggregate_id,aggregate_version,payload,created_at,state)
 VALUES(lower(hex(randomblob(16))),'contact.created',NEW.id,1,json_object('schemaVersion',1,'eventType','contact.created','contactId',NEW.id),${nowSql},'pending');
 END;
 CREATE TRIGGER IF NOT EXISTS crm_booking_lifecycle AFTER UPDATE ON bookings
 WHEN (NEW.state='confirmed' AND (OLD.state!='confirmed' OR NEW.starts!=OLD.starts OR NEW.ends!=OLD.ends))
 OR (OLD.state='confirmed' AND NEW.state='released') BEGIN
 INSERT INTO growth_outbox(id,event_type,aggregate_id,aggregate_version,payload,created_at,state)
 SELECT lower(hex(randomblob(16))),kind,NEW.id,
 COALESCE((SELECT max(aggregate_version) FROM growth_outbox WHERE aggregate_id=NEW.id AND event_type=kind),0)+1,
 json_object('schemaVersion',1,'eventType',kind,'bookingId',NEW.id,'contactId',NEW.contact_id,'starts',NEW.starts,'ends',NEW.ends),
 ${nowSql},'pending'
 FROM (SELECT CASE WHEN NEW.state='released' THEN 'appointment.cancelled' WHEN OLD.state='confirmed' THEN 'appointment.rescheduled' ELSE 'appointment.booked' END AS kind);
 END;`);
}
export function listCrmWorkflows(db){return db.prepare('SELECT '+aliases+' FROM automation_definitions WHERE crm_timing IS NOT NULL ORDER BY created_at,id').all()}
export function saveCrmWorkflow(db,input,at=Date.now()){
 const name=text(input.name,120),description=String(input.description??'').trim().slice(0,500);
 if(!crmTriggers.includes(input.trigger)||!['review','send_email'].includes(input.action)||!['immediate','delay','before_appointment'].includes(input.timing))throw Error('Invalid trigger, action or timing');
 const stage=input.stage||null,offset=input.offsetMs??0;
 if(stage&&(!stages.includes(stage)||!input.trigger.startsWith('opportunity.')))throw Error('Stage condition not supported');
 if(!Number.isSafeInteger(offset)||offset<0||offset>90*DAY||offset%MIN!==0||input.timing==='immediate'&&offset!==0||input.timing!=='immediate'&&offset<MIN||input.timing==='before_appointment'&&!['appointment.booked','appointment.rescheduled'].includes(input.trigger))throw Error('Invalid execution timing');
 const template=input.action==='send_email'?templateVersion(db,input.templateId):null;
 // Billing template variables are not meaningful for generic CRM events.
 if(template&&/\{\{\s*(?:amount|reference|due|paid|cycle|payment_link|portal_link)\s*\}\}/.test(template.subject+template.body))throw Error('Choose a non-billing template');
 return atomic(db,()=>{
 const old=input.id?get(db,input.id):null;if(input.id&&(!old||old.version!==input.expectedVersion||old.status==='archived'))throw Error('Workflow changed or archived');
 const id=old?.id??randomUUID(),v=(old?.version??0)+1;
 if(old)db.prepare("UPDATE automation_definitions SET name=?,description=?,trigger=?,status='draft',revision=?,crm_stage=?,action=?,template_id=?,crm_timing=?,delay_seconds=?,updated_at=?,activated_at=0,crm_active_after_rowid=NULL WHERE id=?").run(name,description,input.trigger,v,stage,input.action,template?.id??null,input.timing,offset/1000,at,id);
 else db.prepare("INSERT INTO automation_definitions(id,name,description,trigger,status,revision,crm_stage,action,template_id,crm_timing,delay_seconds,created_at,updated_at,condition_kind,min_amount) VALUES(?,?,?,?,'draft',1,?,?,?,?,?,?,?,'any',0)").run(id,name,description,input.trigger,stage,input.action,template?.id??null,input.timing,offset/1000,at,at);
 invalidate(db,id,'workflow-edited',at);
 audit(db,{key:id,type:input.trigger},'draft','Workflow saved',at);return get(db,id);
 });
}
function invalidate(db,id,reason,at){
 const jobs=db.prepare("SELECT id,trigger,state FROM crm_automation_jobs WHERE workflow_id=? AND state IN ('held','pending')").all(id);
 for(const j of jobs)finish(db,j,'cancelled',reason,at);
}
export function changeCrmWorkflow(db,{id,expectedVersion,status},at=Date.now()){
 if(!['active','paused','archived'].includes(status))throw Error('Invalid status');
 return atomic(db,()=>{const old=get(db,id);if(!old||old.version!==expectedVersion||old.status==='archived')throw Error('Workflow changed or archived');
 if(old.status===status)return old;
 if(status==='active'&&db.prepare("SELECT id FROM automation_definitions WHERE trigger=? AND status='active' AND id<>?").get(old.trigger,id))throw Error('Pause the active automation for this trigger first');
 db.prepare('UPDATE automation_definitions SET status=?,revision=revision+1,activation=activation+1,updated_at=?,activated_at=?,crm_active_after_rowid=? WHERE id=?').run(status,at,status==='active'?at:0,status==='active'?db.prepare('SELECT COALESCE(max(rowid),0) n FROM growth_outbox').get().n:null,id);
 invalidate(db,id,'workflow-state-changed',at);
 audit(db,{key:id,type:old.trigger},status,'Workflow status changed',at);return get(db,id)});
}
export function duplicateCrmWorkflow(db,id,at=Date.now()){
 const w=get(db,id);if(!w)throw Error('Workflow not found');
 return saveCrmWorkflow(db,{name:(w.name+' (copy)').slice(0,120),description:w.description,trigger:w.trigger,stage:w.stage,action:w.action,templateId:w.template_id,timing:w.timing,offsetMs:w.offset_ms},at);
}
export function testCrmWorkflow(db,id,syntheticStage='new'){
 const w=get(db,id);if(!w)throw Error('Workflow not found');
 if(!stages.includes(syntheticStage))throw Error('Invalid synthetic stage');
 return {synthetic:true,delivery:false,trigger:w.trigger,conditionMatches:!w.stage||w.stage===syntheticStage,action:w.action,timing:w.timing,offsetMs:w.offset_ms,preview:w.template_id?renderTemplate(templateVersion(db,w.template_id),{...sampleContext,name:'Synthetic',service:'Website consultation'}):null};
}
function finish(db,j,state,reason,at,next=at){
 const expected=j.state??null;
 const changed=db.prepare('UPDATE crm_automation_jobs SET state=?,reason=?,next_at=?,lease_until=0 WHERE id=? AND (? IS NULL OR state=?)').run(state,reason,next,j.id,expected,expected);
 if(!changed.changes)return;
 audit(db,{key:j.id,type:j.trigger},state,reason,at);
}
function details(db,e){
 const p=JSON.parse(e.payload);
 if(p.schemaVersion!==1||p.eventType!==e.event_type)throw Error('Invalid event');
 if(e.event_type.startsWith('opportunity.')){
 const o=db.prepare('SELECT * FROM opportunities WHERE id=?').get(p.opportunityId);
 if(!o||o.version!==p.version||o.stage!==p.stage)return null;
 return {contactId:o.contact_id,opportunityId:o.id,opportunityVersion:o.version,stage:o.stage};
 }
 if(e.event_type.startsWith('appointment.')){
 const b=db.prepare('SELECT * FROM bookings WHERE id=?').get(p.bookingId);
 const state=e.event_type==='appointment.cancelled'?'released':'confirmed';
 if(!b||b.state!==state||b.starts!==p.starts||b.ends!==p.ends||b.contact_id!==p.contactId)return null;
 return {contactId:b.contact_id,bookingId:b.id,starts:b.starts};
 }
 if(e.event_type==='contact.created'&&p.contactId===e.aggregate_id)return {contactId:p.contactId};
 throw Error('Unsupported native event');
}
function recipient(db,contactId,category){
 const c=db.prepare('SELECT * FROM contacts WHERE id=?').get(contactId);if(!c)return null;
 const email=address(c.email);if(!validEmail(email))return null;
 // An ambiguous address or explicit suppression must not receive any automation.
 const matches=db.prepare('SELECT id,archive FROM contacts WHERE lower(trim(email))=?').all(email);
 if(matches.length!==1)return null;
 let flags;try{flags=c.archive?JSON.parse(c.archive):{}}catch{return null}
 if(!flags||flags.dnd||flags.doNotDisturb)return null;
 if(category==='marketing'&&db.prepare('SELECT permitted FROM marketing_permissions WHERE contact_id=?').get(contactId)?.permitted!==1)return null;
 return {email,name:c.name};
}
export function dispatchCrmEvents(db,at=Date.now()){
 const events=db.prepare("SELECT rowid AS event_sequence,* FROM growth_outbox WHERE state='pending' AND event_type IN ("+crmTriggers.map(()=>'?').join(',')+") ORDER BY created_at,id LIMIT 100").all(...crmTriggers);
 for(const e of events)atomic(db,()=>{
 if(db.prepare('SELECT state FROM growth_outbox WHERE id=?').get(e.id)?.state!=='pending')return;
 let d;try{d=details(db,e)}catch{db.prepare("UPDATE growth_outbox SET state='failed' WHERE id=?").run(e.id);audit(db,{key:e.id,type:e.event_type},'failed','Invalid internal event',at);return}
 const active=db.prepare("SELECT "+aliases+" FROM automation_definitions WHERE crm_timing IS NOT NULL AND status='active' AND trigger=? AND activated_at<=? AND crm_active_after_rowid<?").all(e.event_type,e.created_at,e.event_sequence);
 for(const w of active){
 if(!d||w.stage&&w.stage!==d.stage)continue;
 const due=w.timing==='before_appointment'?d.starts-w.offset_ms:e.created_at+w.offset_ms;
 if(due<e.created_at&&w.timing==='before_appointment')continue;
 let t=null,c=null,rendered=null,state='pending',reason='Internal review scheduled';
 if(w.action==='send_email'){
 try{t=templateVersion(db,w.template_id);c=recipient(db,d.contactId,t.kind);if(!c)throw Error();rendered=renderTemplate(t,{name:c.name,service:'Fenn Digital services'});state='held';reason='Awaiting owner approval';}
 catch{state='cancelled';reason='Recipient, consent or template unavailable'}
 }
 const id=randomUUID();
 const result=db.prepare(`INSERT OR IGNORE INTO crm_automation_jobs(id,workflow_id,workflow_version,event_id,trigger,contact_id,booking_id,booking_starts,opportunity_id,opportunity_version,template_id,template_version,category,recipient_hash,subject,body,due_at,next_at,state,reason)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,w.id,w.version,e.id,e.event_type,d.contactId??null,d.bookingId??null,d.starts??null,d.opportunityId??null,d.opportunityVersion??null,t?.id??null,t?.version??null,t?.kind??null,c?hash(c.email):null,rendered?.subject??null,rendered?.body??null,due,due,state,reason);
 if(result.changes)audit(db,{key:id,type:e.event_type},state,reason,at);
 }
 db.prepare("UPDATE growth_outbox SET state='delivered' WHERE id=?").run(e.id);
 });
}
function currentDetails(db,j,at){
 const w=get(db,j.workflow_id);
 if(!w||w.status!=='active'||w.version!==j.workflow_version)return null;
 const e=db.prepare('SELECT * FROM growth_outbox WHERE id=?').get(j.event_id);let d;try{d=details(db,e)}catch{return null}
 if(!d||d.contactId!==j.contact_id||w.stage&&w.stage!==d.stage)return null;
 if(j.booking_id&&j.trigger!=='appointment.cancelled'&&j.booking_starts<=at)return null;
 return d;
}
function recheck(db,j,at){
 if(!currentDetails(db,j,at))return null;
 const c=recipient(db,j.contact_id,j.category);
 return c&&hash(c.email)===j.recipient_hash?c:null;
}
export function approveCrmJob(db,{id,confirmation},at=Date.now()){
 if(confirmation!=='APPROVE EMAIL')throw Error('Explicit approval required');
 return atomic(db,()=>{const j=db.prepare("SELECT * FROM crm_automation_jobs WHERE id=? AND state='held'").get(id);
 if(!j||!recheck(db,j,at))throw Error('Job no longer eligible');
 db.prepare("UPDATE crm_automation_jobs SET approved_at=?,state='pending',reason=NULL WHERE id=?").run(at,id);
 audit(db,{key:id,type:j.trigger},'pending','Owner approved email',at);return {id,state:'pending'}});
}
export function crmAutomationHistory(db){
 return db.prepare('SELECT id,workflow_id,trigger,state,reason,due_at,next_at,attempts,approved_at FROM crm_automation_jobs ORDER BY rowid DESC LIMIT 300').all();
}
export function crmJobReview(db,id,at=Date.now()){
 const j=db.prepare('SELECT * FROM crm_automation_jobs WHERE id=?').get(id);
 if(!j||!j.template_id)throw Error('Email job not found');
 const c=recheck(db,j,at);
 return {id:j.id,state:j.state,eligible:Boolean(c),recipient:c?.email??null,subject:j.subject,body:j.body,templateId:j.template_id,templateVersion:j.template_version,dueAt:j.due_at};
}
export function crmAutomationAlerts(db){
 const jobs=db.prepare("SELECT id,workflow_id,trigger,reason,attempts,next_at FROM crm_automation_jobs WHERE state='failed' ORDER BY next_at DESC LIMIT 100").all();
 const events=db.prepare("SELECT id,event_type AS trigger,created_at FROM growth_outbox WHERE state='failed' AND event_type IN ("+crmTriggers.map(()=>'?').join(',')+") ORDER BY created_at DESC LIMIT 100").all(...crmTriggers);
 return {jobs,events,failedJobCount:db.prepare("SELECT count(*) n FROM crm_automation_jobs WHERE state='failed'").get().n};
}
export async function runCrmAutomation(db,{mail,mailbox,approvedMailbox='',enabled=false,verifyBooking,clock=Date.now}={}){
 let now=clock();dispatchCrmEvents(db,now);
 // Pending and held jobs are invalidated even while delivery is disabled.
 for(const j of db.prepare("SELECT * FROM crm_automation_jobs WHERE state IN ('held','pending')").all()){
 if(!(j.template_id?recheck(db,j,now):currentDetails(db,j,now)))finish(db,j,'cancelled','Event, recipient or condition changed',now);
 else if(!j.template_id&&j.state==='pending'&&j.next_at<=now)finish(db,j,'review','Internal review ready',now);
 }
 if(!enabled||!mail||!approvedMailbox||address(mailbox?.())!==address(approvedMailbox))return;
 // A previously interrupted send is retried with the same idempotency key.
 for(const j of db.prepare("SELECT * FROM crm_automation_jobs WHERE state='sending' AND lease_until<=?").all(now)){finish(db,j,j.attempts>=4?'failed':'pending',j.attempts>=4?'Interrupted delivery; owner review required':'Recover reserved delivery',now);}
 for(const j of db.prepare("SELECT * FROM crm_automation_jobs WHERE state='pending' AND approved_at IS NOT NULL AND next_at<=? ORDER BY next_at,id LIMIT 20").all(now)){
 now=clock();const c=recheck(db,j,now);if(!c){finish(db,j,'cancelled','Event, recipient or condition changed',now);continue}
 if(!db.prepare("UPDATE crm_automation_jobs SET state='sending',attempts=attempts+1,lease_until=? WHERE id=? AND state='pending'").run(now+5*MIN,j.id).changes)continue;
 j.state='sending';
 audit(db,{key:j.id,type:j.trigger},'sending','Delivery reserved',now);
 try{
 if(j.booking_id&&j.trigger!=='appointment.cancelled'){
 if(!verifyBooking)throw Error('Verification unavailable');
 if(!await verifyBooking(db.prepare('SELECT * FROM bookings WHERE id=?').get(j.booking_id))){finish(db,j,'cancelled','Calendar event changed',clock());continue}
 }
 if(!recheck(db,j,clock())||address(mailbox?.())!==address(approvedMailbox)){finish(db,j,'cancelled','Eligibility changed',clock());continue}
 await mail.send({requestId:j.id,contactId:j.contact_id,expectedRecipient:c.email,expectedMailbox:approvedMailbox,subject:j.subject,body:j.body});
 finish(db,j,'sent','Provider confirmed',clock());
 }catch{const attempt=j.attempts+1;finish(db,j,attempt>=4?'failed':'pending',attempt>=4?'Delivery unconfirmed; owner review required':'Retry using same request ID',clock(),clock()+MIN*2**(attempt-1))}
 }
}
