import {randomUUID} from 'node:crypto';

export const legacyId=trigger=>'legacy:'+trigger;
const states=['draft','active','paused','archived'];
const get=(db,id)=>db.prepare('SELECT * FROM automation_definitions WHERE id=?').get(id);
export function migrateDefinitions(db,triggers){
 db.exec(`CREATE TABLE IF NOT EXISTS automation_definitions(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', trigger TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('draft','active','paused','archived')),
 action TEXT NOT NULL CHECK(action IN ('send_email','send_sms')), template_id TEXT REFERENCES marketing_templates(id),
 condition_kind TEXT NOT NULL, min_amount INTEGER NOT NULL, delay_seconds INTEGER NOT NULL DEFAULT 0,
 revision INTEGER NOT NULL DEFAULT 1, activation INTEGER NOT NULL DEFAULT 1, activated_at INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 crm_stage TEXT,crm_timing TEXT,crm_active_after_rowid INTEGER,crm_action TEXT CHECK(crm_action IN ('review','send_email')));
 CREATE UNIQUE INDEX IF NOT EXISTS automation_active_trigger ON automation_definitions(trigger) WHERE status='active';`);
 const columns=new Set(db.prepare("PRAGMA table_info(automation_definitions)").all().map(c=>c.name));
 for(const [name,type] of [["crm_stage","TEXT"],["crm_timing","TEXT"],["crm_active_after_rowid","INTEGER"],["crm_action","TEXT CHECK(crm_action IN ('review','send_email'))"]])if(!columns.has(name))db.exec("ALTER TABLE automation_definitions ADD COLUMN "+name+" "+type);
 for(const t of triggers)db.prepare(`INSERT OR IGNORE INTO automation_definitions(id,name,description,trigger,status,action,template_id,condition_kind,min_amount,created_at,updated_at)
 SELECT ?,?,?,trigger,CASE enabled WHEN 1 THEN 'active' ELSE 'paused' END,action,template_id,condition_kind,min_amount,updated_at,updated_at FROM native_workflows WHERE trigger=?`).run(legacyId(t.id),t.label,t.trigger,t.id);
}
export function definitions(db,triggers){
 return {triggers:triggers.map(t=>({id:t.id,label:t.trigger,name:t.label})),definitions:db.prepare(`SELECT d.*,t.name AS template_name FROM automation_definitions d LEFT JOIN marketing_templates t ON t.id=d.template_id WHERE d.trigger NOT IN ('marketing.step','workflow.graph') ORDER BY CASE status WHEN 'archived' THEN 1 ELSE 0 END,name COLLATE NOCASE,id`).all().map(d=>({...d,action:d.crm_action??d.action}))};
}
export function activeDefinition(db,trigger){return db.prepare("SELECT * FROM automation_definitions WHERE trigger=? AND status='active'").get(trigger)}
export function jobDefinition(db,j){const d=get(db,j.automation_id||legacyId(j.type));return d?.status==='active'&&d.trigger===j.type&&d.activation===(j.automation_activation??1)?d:null}
function record(db,d,state,reason,at){db.prepare('INSERT INTO native_automation_audit(job_key,trigger,state,reason,created_at) VALUES(?,?,?,?,?)').run('definition:'+d.id,d.trigger,'definition_'+state,d.name+': '+reason,at)}
function transaction(db,fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}}
function checked(db,input){const d=get(db,input.id);if(!d||d.trigger==='workflow.graph')throw Error('Automation not found');if(d.revision!==input.expectedRevision)throw Error('Automation changed; refresh before editing');return d}
function syncLegacy(db,d){
 if(d.id!==legacyId(d.trigger))return;
 db.prepare('UPDATE native_workflows SET enabled=?,template_id=COALESCE(?,template_id),condition_kind=?,min_amount=?,action=?,updated_at=? WHERE trigger=?').run(Number(d.status==='active'),d.template_id,d.condition_kind,d.min_amount,'send_email',d.updated_at,d.trigger);
}
function validated(db,input,triggers){
 const name=typeof input.name==='string'?input.name.trim():'',description=typeof input.description==='string'?input.description.trim():'';
 if(!name||name.length>120||description.length>2000)throw Error('Enter a name (120 characters max) and description (2,000 max)');
 if(!triggers.some(t=>t.id===input.trigger)||!['any','invoice','subscription'].includes(input.conditionKind)||!Number.isSafeInteger(input.minAmount)||input.minAmount<0||input.minAmount>99999999||!Number.isSafeInteger(input.delaySeconds)||input.delaySeconds<0||input.delaySeconds>604800||input.delaySeconds%60!==0||!['send_email','send_sms'].includes(input.action))throw Error('Invalid automation configuration');
 let template=null;
 if(input.action==='send_email'){
  template=db.prepare('SELECT id,kind FROM marketing_templates WHERE archived=0 AND id=?').get(input.templateId??'');
  if(template?.kind!=='transactional')throw Error('Choose a transactional email template from Marketing');
 }
 return [name,description,input.trigger,input.action,template?.id??null,input.conditionKind,input.minAmount,input.delaySeconds];
}
export function saveDefinition(db,input,triggers,at=Date.now()){
 return transaction(db,()=>{
  const values=validated(db,input,triggers),old=input.id?checked(db,input):null,id=old?.id||randomUUID();
  if(old?.crm_timing)throw Error('Use the CRM automation definition editor');
  if(old?.status==='archived')throw Error('Archived automations are read-only; duplicate to edit');
  if(old?.status==='active')throw Error('Pause the automation before editing its configuration');
  if(old?.id.startsWith('legacy:')&&old.trigger!==input.trigger)throw Error('Duplicate this original blueprint to change its trigger');
  if(old)db.prepare('UPDATE automation_definitions SET name=?,description=?,trigger=?,action=?,template_id=?,condition_kind=?,min_amount=?,delay_seconds=?,revision=revision+1,updated_at=? WHERE id=?').run(...values,at,id);
  else db.prepare("INSERT INTO automation_definitions(name,description,trigger,action,template_id,condition_kind,min_amount,delay_seconds,id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,'draft',?,?)").run(...values,id,at,at);
  const d=get(db,id);syncLegacy(db,d);record(db,d,old?'edited':'created',old?'Configuration updated':'Draft created',at);return d;
 });
}
export function definitionAction(db,input,{render,at=Date.now()}={}){
 return transaction(db,()=>{
  const d=checked(db,input),operation=input.operation;
  if(d.crm_timing)throw Error('Use the CRM automation definition editor');
  if(operation==='test'){
   const result=d.action==='send_email'?render(d.template_id):null;
   const matches=d.condition_kind==='any'||d.condition_kind===(d.trigger.startsWith('subscription_')||d.trigger==='renewal_receipt'?'subscription':'invoice');
   const conditionMet=matches&&15000>=d.min_amount;
   record(db,d,'tested','Synthetic preview only; no delivery',at);
   return {simulated:true,conditionMet,delaySeconds:d.delay_seconds,action:d.action,preview:result};
  }
  if(operation==='duplicate'){
   const id=randomUUID();db.prepare(`INSERT INTO automation_definitions(id,name,description,trigger,status,action,template_id,condition_kind,min_amount,delay_seconds,created_at,updated_at) VALUES(?,?,?,?,'draft',?,?,?,?,?,?,?)`).run(id,(d.name+' (copy)').slice(0,120),d.description,d.trigger,d.action,d.template_id,d.condition_kind,d.min_amount,d.delay_seconds,at,at);
   const copy=get(db,id);record(db,copy,'duplicated','Draft copied from '+d.name,at);return copy;
  }
  if(d.status==='archived')throw Error('Archived automations are read-only');
  const target={activate:'active',pause:'paused',archive:'archived'}[operation];
  if(!states.includes(target)||target===d.status||operation==='pause'&&d.status!=='active')throw Error('Invalid status transition');
  if(target==='active'){
   if(d.action!=='send_email')throw Error('SMS delivery is not configured for billing events; keep this automation in draft');
   if(activeDefinition(db,d.trigger))throw Error('Pause the active automation for this trigger before activating another');
  }
  db.prepare('UPDATE automation_definitions SET status=?,revision=revision+1,activation=activation+1,activated_at=?,updated_at=? WHERE id=?').run(target,target==='active'?at:d.activated_at,at,d.id);
  const updated=get(db,d.id);syncLegacy(db,updated);record(db,updated,target,'Status changed to '+target,at);return updated;
 });
}
// Compatibility with the original owner-only settings endpoint. Preserve old callers and pinned jobs.
export function legacySave(db,input,at){
 return transaction(db,()=>{
  const d=get(db,legacyId(input.trigger));if(!d||d.status==='archived')throw Error('Original blueprint has been archived');
  const active=activeDefinition(db,input.trigger);if(input.enabled&&active&&active.id!==d.id)throw Error('Another automation is active for this trigger');
  const status=input.enabled?'active':'paused';
  db.prepare('UPDATE automation_definitions SET status=?,template_id=?,condition_kind=?,min_amount=?,action=?,revision=revision+1,activation=activation+?,updated_at=? WHERE id=?').run(status,input.templateId,input.conditionKind,input.minAmount,input.action,Number(status!==d.status),at,d.id);
  syncLegacy(db,get(db,d.id));
 });
}
