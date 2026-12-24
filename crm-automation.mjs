import {communicationAllowed} from './communication-policy.mjs';
import {graphJobEligible} from './workflow-graphs.mjs';
// Native non-billing dispatch. Existing Stripe and appointment notification workers
// remain authoritative for their standard notifications; no provider calls by default.
import {randomUUID,createHash} from 'node:crypto';
import {atomic} from './store.mjs';
import {worker as nativeWorker} from './native-outbox.mjs';
import {templateVersion,renderTemplate,sampleContext,audit} from './marketing-automation.mjs';
const MIN=60000, DAY=86400000;
export const crmTriggers=['contact.created','opportunity.created','opportunity.stage_changed','appointment.booked','appointment.rescheduled','appointment.cancelled'];
const stages=['new','qualified','consultation','proposal','won','lost'];
const text=(v,n)=>typeof v==='string'&&v.trim()&&v.length<=n?v.trim():(()=>{throw Error('Invalid automation text')})();
const hash=v=>createHash('sha256').update(v).digest('hex');
const address=v=>String(v??'').trim().toLowerCase();
const validEmail=v=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const aliases='*,crm_action AS action,revision AS version,crm_stage AS stage,crm_timing AS timing,delay_seconds*1000 AS offset_ms,activated_at AS active_at,crm_active_after_rowid AS active_after_rowid';
const get=(db,id)=>db.prepare('SELECT '+aliases+' FROM automation_definitions WHERE id=? AND crm_timing IS NOT NULL').get(id);
export function migrateCrmAutomation(db){
 db.exec(` CREATE TABLE IF NOT EXISTS crm_automation_jobs(
 id TEXT PRIMARY KEY,workflow_id TEXT NOT NULL REFERENCES automation_definitions(id),
 workflow_version INTEGER NOT NULL,event_id TEXT NOT NULL REFERENCES native_outbox(id),trigger TEXT NOT NULL,business_key TEXT NOT NULL,
 contact_id TEXT,booking_id TEXT,booking_starts INTEGER,booking_ends INTEGER,opportunity_id TEXT,opportunity_version INTEGER,
 template_id TEXT,template_version INTEGER,category TEXT,recipient_hash TEXT,subject TEXT,body TEXT,
 due_at INTEGER NOT NULL,next_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,
 state TEXT NOT NULL CHECK(state IN ('held','pending','sending','sent','review','cancelled','failed')),
 reason TEXT,approved_at INTEGER, UNIQUE(workflow_id,event_id),UNIQUE(workflow_id,business_key));
 CREATE INDEX IF NOT EXISTS crm_automation_ready ON crm_automation_jobs(state,next_at);
 `);
}
export function listCrmWorkflows(db){return db.prepare('SELECT '+aliases+' FROM automation_definitions WHERE crm_timing IS NOT NULL ORDER BY created_at,id').all()}
export function saveCrmWorkflow(db,input,at=Date.now()){
 const name=text(input.name,120),description=String(input.description??'').trim().slice(0,500);
 if(!crmTriggers.includes(input.trigger)||!['review','send_email'].includes(input.action)||!['immediate','delay','before_appointment'].includes(input.timing))throw Error('Invalid trigger, action or timing');
 const stage=input.stage||null,offset=input.offsetMs??0;
 if(stage&&(!stages.includes(stage)||!input.trigger.startsWith('opportunity.')))throw Error('Stage condition not supported');
 if(!Number.isSafeInteger(offset)||offset<0||offset>90*DAY||offset%MIN!==0||input.timing==='immediate'&&offset!==0||input.timing!=='immediate'&&offset<MIN||input.timing==='before_appointment'&&!['appointment.booked','appointment.rescheduled'].includes(input.trigger))throw Error('Invalid execution timing');
 const template=input.action==='send_email'?templateVersion(db,input.templateId):null;
 if(template?.archived)throw Error('Choose a current template');
 // Billing template variables are not meaningful for generic CRM events.
 if(template&&/\{\{\s*(?:amount|reference|due|paid|cycle|payment_link|portal_link)\s*\}\}/.test(template.subject+template.body))throw Error('Choose a non-billing template');
 return atomic(db,()=>{
 const old=input.id?get(db,input.id):null;if(input.id&&(!old||old.version!==input.expectedVersion||old.status==='archived'))throw Error('Workflow changed or archived');
 const id=old?.id??randomUUID(),v=(old?.version??0)+1;
 if(old)db.prepare("UPDATE automation_definitions SET name=?,description=?,trigger=?,status='draft',revision=?,crm_stage=?,crm_action=?,template_id=?,crm_timing=?,delay_seconds=?,updated_at=?,activated_at=0,crm_active_after_rowid=NULL WHERE id=?").run(name,description,input.trigger,v,stage,input.action,template?.id??null,input.timing,offset/1000,at,id);
 else db.prepare("INSERT INTO automation_definitions(id,name,description,trigger,status,revision,crm_stage,crm_action,template_id,crm_timing,delay_seconds,created_at,updated_at,condition_kind,min_amount,action) VALUES(?,?,?,?,'draft',1,?,?,?,?,?,?,?,'any',0,'send_email')").run(id,name,description,input.trigger,stage,input.action,template?.id??null,input.timing,offset/1000,at,at);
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
 db.prepare('UPDATE automation_definitions SET status=?,revision=revision+1,activation=activation+1,updated_at=?,activated_at=?,crm_active_after_rowid=? WHERE id=?').run(status,at,status==='active'?at:0,status==='active'?db.prepare('SELECT COALESCE(max(rowid),0) n FROM native_outbox').get().n:null,id);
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
const nativeToCrm={
 'contact.created':'contact.created','opportunity.created':'opportunity.created',
 'opportunity.stage_changed':'opportunity.stage_changed','appointment.confirmed':'appointment.booked',
 'appointment.rescheduled':'appointment.rescheduled','appointment.released':'appointment.cancelled'
};
function details(db,e){
 const trigger=nativeToCrm[e.eventType];if(!trigger)throw Error('Unsupported native event');
 if(trigger.startsWith('opportunity.')){
 const o=db.prepare('SELECT * FROM opportunities WHERE id=?').get(e.recordId);
 if(!o||o.version!==e.data.version||o.stage!==e.data.stage)return null;
 return {contactId:o.contact_id,opportunityId:o.id,opportunityVersion:o.version,stage:o.stage,businessKey:trigger+':'+o.id+':'+o.version};
 }
 if(trigger.startsWith('appointment.')){
 const b=db.prepare('SELECT * FROM bookings WHERE id=?').get(e.recordId);
 const state=trigger==='appointment.cancelled'?'released':'confirmed';
 if(!b||b.state!==state||!b.contact_id)return null; // Failed reservations are not customer cancellations.
 return {contactId:b.contact_id,bookingId:b.id,starts:b.starts,ends:b.ends,businessKey:trigger+':'+b.id+':'+b.starts+':'+b.ends};
 }
 if(trigger==='contact.created'){
 const c=db.prepare('SELECT id,source_id FROM contacts WHERE id=?').get(e.recordId);
 if(!c||c.source_id!==null)return null; // Historical imports never enqueue communications.
 return {contactId:c.id,businessKey:trigger+':'+c.id};
 }
 return null;
}
function recipient(db,contactId,category){
 const c=db.prepare('SELECT * FROM contacts WHERE id=?').get(contactId);if(!c||!communicationAllowed(db,contactId,'email',category))return null;
 const email=address(c.email);if(!validEmail(email))return null;
 // An ambiguous address or explicit suppression must not receive any automation.
 const matches=db.prepare('SELECT id,archive FROM contacts WHERE lower(trim(email))=?').all(email);
 if(matches.length!==1)return null;
 let flags;try{flags=c.archive?JSON.parse(c.archive):{}}catch{return null}
 if(!flags||flags.dnd||flags.doNotDisturb)return null;
 if(category==='marketing'&&db.prepare('SELECT permitted FROM marketing_permissions WHERE contact_id=?').get(contactId)?.permitted!==1)return null;
 return {email,name:c.name};
}
// The SCRUM-27 worker owns claims, receipts and transaction boundaries.
// Handler only inserts downstream jobs, never makes network calls or starts a transaction.
function handleCrmEvent(db,e,_jobKey,at){
 const trigger=nativeToCrm[e.eventType],d=details(db,e);
 const sequence=db.prepare('SELECT rowid n FROM native_outbox WHERE id=?').get(e.eventId).n;
 const active=db.prepare("SELECT "+aliases+" FROM automation_definitions WHERE crm_timing IS NOT NULL AND status='active' AND trigger=? AND activated_at<=? AND crm_active_after_rowid<?").all(trigger,e.createdAt,sequence);
 for(const w of active){
 if(!d||w.stage&&w.stage!==d.stage)continue;
 const due=w.timing==='before_appointment'?d.starts-w.offset_ms:e.createdAt+w.offset_ms;
 if(due<e.createdAt&&w.timing==='before_appointment')continue;
 let t=null,c=null,rendered=null,state='pending',reason='Internal review scheduled';
 if(w.action==='send_email'){
 try{t=templateVersion(db,w.template_id);c=recipient(db,d.contactId,t.kind);if(!c)throw Error();rendered=renderTemplate(t,{name:c.name,service:'Fenn Digital services'});state='held';reason='Awaiting owner approval';}
 catch{state='cancelled';reason='Recipient, consent or template unavailable'}
 }
 const id=randomUUID();
 const result=db.prepare(`INSERT OR IGNORE INTO crm_automation_jobs(id,workflow_id,workflow_version,event_id,trigger,business_key,contact_id,booking_id,booking_starts,booking_ends,opportunity_id,opportunity_version,template_id,template_version,category,recipient_hash,subject,body,due_at,next_at,state,reason)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,w.id,w.version,e.eventId,trigger,d.businessKey,d.contactId??null,d.bookingId??null,d.starts??null,d.ends??null,d.opportunityId??null,d.opportunityVersion??null,t?.id??null,t?.version??null,t?.kind??null,c?hash(c.email):null,rendered?.subject??null,rendered?.body??null,due,due,state,reason);
 if(result.changes)audit(db,{key:id,type:trigger},state,reason,at);
 }
}
import {campaignEligible,handleCampaignStep} from './marketing-campaigns.mjs';
export const crmEventHandlers=new Map(Object.keys(nativeToCrm).map(type=>[type,handleCrmEvent]));
// Fixture helper only; production registers handlers in the single outbox worker.
crmEventHandlers.set('marketing.step',handleCampaignStep);
export function dispatchCrmEvents(db,at=Date.now()){
 nativeWorker(db,{handlers:crmEventHandlers,now:()=>at}).drain(100);
}
function currentDetails(db,j,at){
 if(j.trigger==='marketing.step')return campaignEligible(db,j,at);
 if(j.graph_enrolment_id)return graphJobEligible(db,j,at);
 const w=get(db,j.workflow_id);
 if(!w||w.status!=='active'||w.version!==j.workflow_version)return null;
 const r=db.prepare('SELECT * FROM native_outbox WHERE id=?').get(j.event_id);let d;try{d=details(db,{eventType:r.type,recordId:r.record_id,data:JSON.parse(r.data)})}catch{return null}
 if(!d||d.contactId!==j.contact_id||d.businessKey!==j.business_key||w.stage&&w.stage!==d.stage)return null;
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
 const events=db.prepare("SELECT id,type AS trigger,created_at FROM native_outbox WHERE status='failed' AND type IN ("+Object.keys(nativeToCrm).map(()=>'?').join(',')+") ORDER BY created_at DESC LIMIT 100").all(...Object.keys(nativeToCrm));
 return {jobs,events,failedJobCount:db.prepare("SELECT count(*) n FROM crm_automation_jobs WHERE state='failed'").get().n};
}
export async function runCrmAutomation(db,{mail,mailbox,approvedMailbox='',enabled=false,campaignEnabled=false,verifyBooking,clock=Date.now}={}){
 let now=clock();
 // Pending and held jobs are invalidated even while delivery is disabled.
 for(const j of db.prepare("SELECT * FROM crm_automation_jobs WHERE state IN ('held','pending')").all()){
 if(j.trigger==='marketing.step'&&j.next_at===Number.MAX_SAFE_INTEGER)continue;
 if(!(j.template_id?recheck(db,j,now):currentDetails(db,j,now)))finish(db,j,'cancelled','Event, recipient or condition changed',now);
 else if(!j.template_id&&j.state==='pending'&&j.next_at<=now)finish(db,j,'review','Internal review ready',now);
 }
 if(!enabled||!mail||!approvedMailbox||address(mailbox?.())!==address(approvedMailbox))return;
 // A previously interrupted send is retried with the same idempotency key.
 for(const j of db.prepare("SELECT * FROM crm_automation_jobs WHERE state='sending' AND lease_until<=?").all(now)){finish(db,j,j.attempts>=4?'failed':'pending',j.attempts>=4?'Interrupted delivery; owner review required':'Recover reserved delivery',now);}
 for(const j of db.prepare("SELECT * FROM crm_automation_jobs WHERE state='pending' AND approved_at IS NOT NULL AND next_at<=? AND (trigger<>'marketing.step' OR ?=1) ORDER BY next_at,id LIMIT 20").all(now,Number(campaignEnabled))){
 if(j.trigger==='marketing.step'&&!campaignEnabled)continue;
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
 await mail.send({requestId:j.id,contactId:j.contact_id,expectedRecipient:c.email,expectedMailbox:approvedMailbox,category:j.category,subject:j.subject,body:j.body});
 finish(db,j,'sent','Provider accepted submission',clock());
 }catch{const attempt=j.attempts+1;finish(db,j,attempt>=4?'failed':'pending',attempt>=4?'Delivery unconfirmed; owner review required':'Retry using same request ID',clock(),clock()+MIN*2**(attempt-1))}
 }
}
