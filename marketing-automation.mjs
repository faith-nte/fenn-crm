import {checkFolder,migrateLibrary} from './marketing-library.mjs';
import {migrateDefinitions,activeDefinition,legacySave} from './automation-definitions.mjs';
import {randomUUID} from 'node:crypto';
const DAY=86400;
const fmtDate=v=>Number.isFinite(v)&&v>0?new Intl.DateTimeFormat('en-GB',{dateStyle:'long',timeZone:'Europe/London'}).format(v*1000):'Not applicable';
const fmtMoney=v=>Number.isSafeInteger(v)?new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP'}).format(v/100):'Not applicable';
export const variables=['name','full_name','service','amount','reference','due','paid','cycle','payment_link','portal_link'];
export const sampleContext={name:'Alex',service:'Website maintenance',amount:15000,reference:'EXAMPLE-001',due:Math.floor(Date.now()/1000)+7*DAY,paid:Math.floor(Date.now()/1000),cycle:'month',link:'[Secure payment link]',portal:'[Secure Stripe customer portal link]'};
const greet='Hi {{name}},\n\n', sign='\n\nFor billing questions, reply to this email.\n\nKind regards,\nFenn Digital', portal='\n\nView your billing account securely in Stripe:\n{{portal_link}}';
const spec=[
 ['invoice_request','Payment request','One-off invoice finalised','Invoice {{reference}} is ready | Fenn Digital','Your invoice is ready.\n\nService: {{service}}\nAmount due: {{amount}}\nInvoice: {{reference}}\nDue date: {{due}}\n\nView and pay securely:\n{{payment_link}}',1],
 ['subscription_checkout','Subscription setup','Subscription checkout created','Set up your subscription | Fenn Digital','Your subscription is ready to set up.\n\nService: {{service}}\nRecurring price: {{amount}} / {{cycle}}\n\nReview terms and complete setup securely:\n{{payment_link}}',1],
 ['payment_receipt','Payment received','Verified successful payment','Payment received – thank you | Fenn Digital','Thank you. Your payment has been recorded.\n\nService: {{service}}\nAmount paid: {{amount}}\nInvoice: {{reference}}\nPayment date: {{paid}}\n\nView your paid invoice:\n{{payment_link}}',1],
 ['subscription_renewal','Renewal reminder','Seven days before automatic renewal','Your subscription renews on {{due}} | Fenn Digital','A friendly reminder that your subscription is due to renew in one week.\n\nService: {{service}}\nRenewal date: {{due}}\nRecurring price: {{amount}} / {{cycle}}\n\nThe final charge may differ if taxes or discounts apply.',1],
 ['invoice_due_7d','Invoice due in 7 days','Manual invoice due within seven days','Invoice {{reference}} is due soon | Fenn Digital','Your invoice is due on {{due}}.\n\nService: {{service}}\nAmount due: {{amount}}\n\nView and pay securely:\n{{payment_link}}',0],
 ['invoice_due_24h','Invoice due in 24 hours','Manual invoice due within 24 hours','Invoice {{reference}} is due tomorrow | Fenn Digital','Your invoice is due on {{due}}.\n\nService: {{service}}\nAmount due: {{amount}}\n\nView and pay securely:\n{{payment_link}}',0],
 ['renewal_receipt','Renewal receipt','Verified subscription renewal payment','Subscription renewal paid | Fenn Digital','Your subscription renewal payment has been recorded.\n\nService: {{service}}\nAmount paid: {{amount}}\nInvoice: {{reference}}\nPayment date: {{paid}}\n\nView your invoice:\n{{payment_link}}',1],
 ['payment_failed','Payment failed','Verified declined or failed invoice payment','Payment needs attention | Fenn Digital','Your invoice payment has not completed.\n\nService: {{service}}\nAmount outstanding: {{amount}}\nInvoice: {{reference}}\n\nUpdate your payment details using the secure portal below.',0],
 ['invoice_overdue','Overdue invoice','Manual invoice past due','Invoice {{reference}} is overdue | Fenn Digital','Your invoice was due on {{due}}.\n\nService: {{service}}\nAmount outstanding: {{amount}}\n\nReview and pay your invoice securely:\n{{payment_link}}',0],
 ['subscription_cancelled','Subscription cancellation','Verified subscription cancelled','Subscription cancelled | Fenn Digital','Your subscription has been cancelled.\n\nService: {{service}}\nPrevious recurring price: {{amount}} / {{cycle}}\n\nReview your billing account below.',0]
];
export const triggerDefinitions=spec.map(([id,label,trigger,subject,body,enabled])=>({id,label,trigger,subject,body:greet+body+portal+sign,enabled:Boolean(enabled)}));
const triggers=new Set(triggerDefinitions.map(t=>t.id));
const requireText=(v,n)=>{if(typeof v!=='string'||!v.trim()||v.length>n)throw Error('Invalid template text');return v.trim()};
function validateTemplate(input){
 const name=requireText(input.name,120),subject=requireText(input.subject,200),body=requireText(input.body,20000);
 if(/[\r\n\x00-\x1f]/.test(subject)||/\x00/.test(body))throw Error('Invalid message characters');
 if(!['transactional','marketing'].includes(input.kind))throw Error('Choose a template category');
 for(const t of [subject,body]){const rest=t.replace(/{{\s*([a-z_]+)\s*}}/g,(_,v)=>{if(!variables.includes(v))throw Error('Unsupported variable: '+v);return ''});if(/{{|}}/.test(rest))throw Error('Invalid variable syntax')}
 return {name,subject,body,kind:input.kind};
}
export function renderTemplate(template,d){
 const values={full_name:String(d.name||'there').trim(),name:String(d.name||'there').trim().split(' ')[0],service:d.service||'Fenn Digital services',amount:fmtMoney(d.amount),reference:d.reference||'Not applicable',due:fmtDate(d.due),paid:fmtDate(d.paid),cycle:d.cycle||'Not applicable',payment_link:d.link||'',portal_link:d.portal||''};
 const render=(s,subject=false)=>s.replace(/{{\s*([a-z_]+)\s*}}/g,(_,k)=>String(values[k]??'').replace(subject?/[\r\n\x00-\x1f]/g:/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,' '));
 const subject=render(template.subject,true),body=render(template.body);
 if(subject.length>200||body.length>20000)throw Error('Rendered email is too large');
 return {subject,body};
}
export function migrateMarketingAutomation(db){
 db.exec(`CREATE TABLE IF NOT EXISTS marketing_templates(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,current_version INTEGER NOT NULL,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS marketing_template_versions(template_id TEXT NOT NULL REFERENCES marketing_templates(id),version INTEGER NOT NULL,subject TEXT NOT NULL,body TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(template_id,version));
 CREATE TABLE IF NOT EXISTS native_workflows(trigger TEXT PRIMARY KEY,enabled INTEGER NOT NULL,template_id TEXT NOT NULL REFERENCES marketing_templates(id),condition_kind TEXT NOT NULL DEFAULT 'any',min_amount INTEGER NOT NULL DEFAULT 0,action TEXT NOT NULL DEFAULT 'send_email',updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS native_automation_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,job_key TEXT NOT NULL,trigger TEXT NOT NULL,state TEXT NOT NULL,reason TEXT,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS billing_template_overrides(record_id TEXT PRIMARY KEY,template_id TEXT NOT NULL REFERENCES marketing_templates(id),version INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS native_invoice_watch(mode TEXT NOT NULL,account_id TEXT NOT NULL,provider_id TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(mode,account_id,provider_id));`);
 for(const t of triggerDefinitions){
  const id='builtin-'+t.id,at=Date.now();
  db.prepare("INSERT OR IGNORE INTO marketing_templates(id,name,kind,current_version,created_at) VALUES(?,?,'transactional',1,?)").run(id,t.label,at);
  db.prepare('INSERT OR IGNORE INTO marketing_template_versions VALUES(?,1,?,?,?)').run(id,t.subject,t.body,at);
  db.prepare("INSERT OR IGNORE INTO native_workflows(trigger,enabled,template_id,updated_at) VALUES(?,?,?,?)").run(t.id,Number(t.enabled),id,at);
 }
 migrateDefinitions(db,triggerDefinitions);
 migrateLibrary(db);
}
export function templateVersion(db,id,version){
 const t=db.prepare('SELECT t.id,t.name,t.kind,t.folder_id,t.archived,v.version,v.subject,v.body,v.created_at FROM marketing_templates t JOIN marketing_template_versions v ON v.template_id=t.id AND v.version=COALESCE(?,t.current_version) WHERE t.id=?').get(version??null,id);
 if(!t)throw Error('Template not found');return t;
}
export function templates(db,archived=false){return db.prepare('SELECT t.id,t.name,t.kind,t.folder_id,t.archived,t.current_version AS version,v.subject,v.body,v.created_at FROM marketing_templates t JOIN marketing_template_versions v ON v.template_id=t.id AND v.version=t.current_version WHERE t.archived=? ORDER BY t.name').all(Number(archived))}
export function saveTemplate(db,input){
 const t=validateTemplate(input),id=input.id||randomUUID(),old=db.prepare('SELECT * FROM marketing_templates WHERE id=?').get(id);
 if(old?.archived)throw Error('Restore this template before editing');
 if(input.id&&!old)throw Error('Template not found');
 if(old&&(old.kind!==t.kind||old.current_version!==input.expectedVersion))throw Error('Template changed; refresh before editing');
 const version=(old?.current_version||0)+1,at=Date.now();
 db.exec('BEGIN IMMEDIATE');try{
  const folder=checkFolder(db,input.folderId===undefined?old?.folder_id:input.folderId);
  if(old)db.prepare('UPDATE marketing_templates SET name=?,current_version=?,folder_id=? WHERE id=?').run(t.name,version,folder,id);
  else db.prepare('INSERT INTO marketing_templates(id,name,kind,current_version,created_at,folder_id) VALUES(?,?,?,?,?,?)').run(id,t.name,t.kind,version,at,folder);
  db.prepare('INSERT INTO marketing_template_versions VALUES(?,?,?,?,?)').run(id,version,t.subject,t.body,at);db.exec('COMMIT');
 }catch(e){db.exec('ROLLBACK');throw e}
 return templateVersion(db,id,version);
}
export function duplicateTemplate(db,id){const t=templateVersion(db,id);return saveTemplate(db,{folderId:t.folder_id,name:(t.name+' (copy)').slice(0,120),kind:t.kind,subject:t.subject,body:t.body})}
export function templateHistory(db,id){templateVersion(db,id);return db.prepare('SELECT version,subject,body,created_at FROM marketing_template_versions WHERE template_id=? ORDER BY version DESC').all(id)}
export function workflows(db){return db.prepare('SELECT w.*,t.name AS template_name FROM native_workflows w JOIN marketing_templates t ON t.id=w.template_id ORDER BY w.trigger').all().map(w=>({...w,trigger_label:triggerDefinitions.find(t=>t.id===w.trigger)?.trigger,label:triggerDefinitions.find(t=>t.id===w.trigger)?.label}))}
export function saveWorkflow(db,input){
 if(!triggers.has(input.trigger)||typeof input.enabled!=='boolean'||input.action!=='send_email'||!['any','invoice','subscription'].includes(input.conditionKind)||!Number.isInteger(input.minAmount)||input.minAmount<0||input.minAmount>99999999)throw Error('Invalid workflow');
 if(templateVersion(db,input.templateId).archived||templateVersion(db,input.templateId).kind!=='transactional')throw Error('Billing workflows require a transactional template');
 legacySave(db,input,Date.now());
 return workflows(db).find(w=>w.trigger===input.trigger);
}
export function setBillingOverride(db,recordId,id){
 if(!id)return;
 const t=templateVersion(db,id);if(t.archived||t.kind!=='transactional')throw Error('Choose a transactional template');
 const prior=db.prepare('SELECT template_id,version FROM billing_template_overrides WHERE record_id=?').get(recordId);
 if(prior&&prior.template_id!==id)throw Error('Existing draft template cannot be changed');
 db.prepare('INSERT OR IGNORE INTO billing_template_overrides VALUES(?,?,?)').run(recordId,t.id,t.version);
}
export function chooseTemplate(db,type,recordId){
 const w=activeDefinition(db,type);if(!w)return null;
 const override=recordId&&['invoice_request','subscription_checkout'].includes(type)?db.prepare('SELECT * FROM billing_template_overrides WHERE record_id=?').get(recordId):null;
 const t=override?templateVersion(db,override.template_id,override.version):templateVersion(db,w.template_id);
 return {template:t,conditionKind:w.condition_kind,minAmount:w.min_amount,automationId:w.id,activation:w.activation,activatedAt:w.activated_at,delaySeconds:w.delay_seconds};
}
export function audit(db,j,state,reason,at=Date.now()){db.prepare('INSERT INTO native_automation_audit(job_key,trigger,state,reason,created_at) VALUES(?,?,?,?,?)').run(j.key,j.type,state,reason??null,at)}
export function automationHistory(db){return db.prepare('SELECT trigger,state,reason,created_at FROM native_automation_audit ORDER BY id DESC LIMIT 300').all()}
export async function controlledTestSend(db,{templateId,version,requestId,confirmation}, {mail,owner,enabled=false,recipient=''}){
 if(!enabled||confirmation!=='SEND TEST'||!recipient||! /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId||'')||!mail.mailbox()||owner?.toLowerCase()!==recipient.toLowerCase())throw Error('Controlled test delivery is not enabled for the approved owner mailbox');
 const matches=db.prepare('SELECT id FROM contacts WHERE lower(trim(email))=lower(trim(?))').all(recipient);
 if(matches.length!==1)throw Error('Approved owner must have exactly one linked CRM contact');
 const t=templateVersion(db,templateId,version),m=renderTemplate(t,sampleContext);
 const j={key:'test:'+requestId,type:'owner_test'};
 audit(db,j,'pending','Owner-controlled test requested');
 try{const result=await mail.send({requestId,contactId:matches[0].id,expectedRecipient:recipient,expectedMailbox:mail.mailbox(),sendId:null,subject:'[CRM TEST] '+m.subject.slice(0,189),body:m.body});audit(db,j,'sent','Owner test accepted by SMTP');return result}
 catch(e){audit(db,j,'uncertain','Owner test failed or unconfirmed');throw e}
}
