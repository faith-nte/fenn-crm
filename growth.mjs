import {communicationAllowed,rememberWithdrawal} from './communication-policy.mjs';
import { randomUUID } from 'node:crypto';
import { atomic } from './store.mjs';

export const STAGES=['new','qualified','consultation','proposal','won','lost'];
const stageSet=new Set(STAGES);
const fail=(message)=>{throw new Error(message)};
const str=(value,max)=>typeof value==='string'&&value.trim().length>0&&value.trim().length<=max?value.trim():fail('Invalid text');
const id=(value)=>str(value,160);
const version=(value)=>Number.isSafeInteger(value)&&value>=1?value:fail('Invalid version');
const money=(v)=>v===null||v===undefined?null:Number.isSafeInteger(v)&&v>=0&&v<=10000000000?v:fail('Invalid amount');
const stage=(v)=>stageSet.has(v)?v:fail('Invalid stage');
const now=()=>Date.now();

export function migrateGrowth(db) {
 atomic(db,()=>db.exec(`
 CREATE TABLE IF NOT EXISTS growth_migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS opportunities (
 id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id), title TEXT NOT NULL,
 stage TEXT NOT NULL CHECK(stage IN ('new','qualified','consultation','proposal','won','lost')),
 amount_minor INTEGER CHECK(amount_minor IS NULL OR amount_minor>=0),
 currency TEXT NOT NULL DEFAULT 'GBP' CHECK(currency='GBP'), lost_reason TEXT,
 version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS opportunities_stage ON opportunities(stage,updated_at);
 CREATE INDEX IF NOT EXISTS opportunities_contact ON opportunities(contact_id);
 CREATE TABLE IF NOT EXISTS opportunity_history (
 id TEXT PRIMARY KEY, opportunity_id TEXT NOT NULL REFERENCES opportunities(id),
 version INTEGER NOT NULL, from_stage TEXT, to_stage TEXT NOT NULL,
 happened_at INTEGER NOT NULL, UNIQUE(opportunity_id,version));
 CREATE TABLE IF NOT EXISTS growth_outbox (
 id TEXT PRIMARY KEY, event_type TEXT NOT NULL, aggregate_id TEXT NOT NULL,
 aggregate_version INTEGER NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
 state TEXT NOT NULL DEFAULT 'held' CHECK(state IN ('held','pending','delivered','failed')),
 UNIQUE(event_type,aggregate_id,aggregate_version));
 CREATE TABLE IF NOT EXISTS marketing_permissions(
 contact_id TEXT PRIMARY KEY REFERENCES contacts(id), permitted INTEGER NOT NULL CHECK(permitted IN (0,1)),
 evidence TEXT NOT NULL, recorded_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS campaign_drafts(
 id TEXT PRIMARY KEY,title TEXT NOT NULL,subject TEXT NOT NULL,body TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'draft' CHECK(state='draft'),created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS campaign_candidates(
 campaign_id TEXT NOT NULL REFERENCES campaign_drafts(id),
 contact_id TEXT NOT NULL REFERENCES contacts(id), PRIMARY KEY(campaign_id,contact_id));
 INSERT OR IGNORE INTO growth_migrations VALUES(1,unixepoch()*1000);
 `));
}
function emit(db,opp,kind,t) {
 // Only identifiers and stage, never contact email, name, notes or message text.
 const payload={schemaVersion:1,eventType:kind,opportunityId:opp.id,stage:opp.stage,version:opp.version};
 db.prepare('INSERT INTO growth_outbox(id,event_type,aggregate_id,aggregate_version,payload,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(),kind,opp.id,opp.version,JSON.stringify(payload),t);
}
function get(db,oppId){return db.prepare('SELECT * FROM opportunities WHERE id=?').get(id(oppId))}
export function createOpportunity(db,input,t=now()) {
 const oppId=id(input.id), contactId=id(input.contactId), title=str(input.title,200), amount=money(input.amountMinor);
 return atomic(db,()=>{
 const existing=get(db,oppId);
 if(existing){if(existing.contact_id!==contactId||existing.title!==title||existing.amount_minor!==amount)fail('Opportunity request conflict');return existing}
 if(!db.prepare('SELECT id FROM contacts WHERE id=?').get(contactId))fail('Contact not found');
 db.prepare("INSERT INTO opportunities(id,contact_id,title,stage,amount_minor,created_at,updated_at) VALUES(?,?,?,'new',?,?,?)").run(oppId,contactId,title,amount,t,t);
 const result=get(db,oppId);
 db.prepare("INSERT INTO opportunity_history VALUES(?,?,1,NULL,'new',?)").run(randomUUID(),oppId,t);
 emit(db,result,'opportunity.created',t); return result;
 });
}
export function moveOpportunity(db,input,t=now()) {
 return atomic(db,()=>moveOpportunityInTransaction(db,input,t));
}
// Used only within an existing durable event transaction.
export function moveOpportunityInTransaction(db,input,t=now()) {
 const key=id(input.id), expected=version(input.expectedVersion), next=stage(input.stage);
 const reason=next==='lost'?str(input.lostReason,500):null;
 const old=get(db,key);if(!old)fail('Opportunity not found');
 if(old.version!==expected)fail('Opportunity changed; refresh before moving');
 if(old.stage===next&&old.lost_reason===reason)return old;
 db.prepare('UPDATE opportunities SET stage=?,lost_reason=?,version=version+1,updated_at=? WHERE id=? AND version=?').run(next,reason,t,key,expected);
 const updated=get(db,key);
 db.prepare('INSERT INTO opportunity_history VALUES(?,?,?,?,?,?)').run(randomUUID(),key,updated.version,old.stage,next,t);
 emit(db,updated,'opportunity.stage_changed',t);return updated;
}
export function listOpportunities(db,filter=null) {
 if(filter!==null)stage(filter);
 return db.prepare('SELECT o.*,c.name AS contact_name FROM opportunities o JOIN contacts c ON c.id=o.contact_id WHERE (? IS NULL OR o.stage=?) ORDER BY o.updated_at DESC,o.id LIMIT 500').all(filter,filter);
}
export function pipelineReport(db) {
 const rows=db.prepare('SELECT stage,COUNT(*) AS count,COUNT(amount_minor) AS valued,SUM(amount_minor) AS amount_minor FROM opportunities GROUP BY stage').all();
 return STAGES.map(stage=>rows.find(r=>r.stage===stage)||{stage,count:0,valued:0,amount_minor:null});
}
export function recordMarketingPermission(db,contactId,permitted,evidence,t=now()){
 return atomic(db,()=>writeMarketingPermission(db,contactId,permitted,evidence,t));
}
export function writeMarketingPermission(db,contactId,permitted,evidence,t){
 if(!db.isTransaction)fail('Permission changes require a transaction');
 if(typeof permitted!=='boolean')fail('Explicit decision required');
 db.prepare('INSERT INTO marketing_permissions VALUES(?,?,?,?) ON CONFLICT(contact_id) DO UPDATE SET permitted=excluded.permitted,evidence=excluded.evidence,recorded_at=excluded.recorded_at').run(id(contactId),Number(permitted),str(evidence,500),t);if(!permitted)rememberWithdrawal(db,contactId,t);
}
export function createCampaignDraft(db,input,t=now()){
 const campaignId=id(input.id),title=str(input.title,200),subject=str(input.subject,200),body=str(input.body,20000);
 if(!Array.isArray(input.contactIds)||input.contactIds.length>1000)fail('Invalid candidate list');
 return atomic(db,()=>{
 const existing=db.prepare('SELECT * FROM campaign_drafts WHERE id=?').get(campaignId);
 if(existing)fail('Draft ID already exists');
 db.prepare('INSERT INTO campaign_drafts(id,title,subject,body,created_at) VALUES(?,?,?,?,?)').run(campaignId,title,subject,body,t);
 for(const c of new Set(input.contactIds.map(id)))db.prepare('INSERT INTO campaign_candidates VALUES(?,?)').run(campaignId,c);
 return {id:campaignId,state:'draft'};
 });
}
export function previewCampaign(db,campaignId) {
 if(!db.prepare('SELECT id FROM campaign_drafts WHERE id=?').get(id(campaignId)))fail('Draft not found');
 const rows=db.prepare('SELECT c.id,c.email,c.archive,p.permitted FROM campaign_candidates a JOIN contacts c ON c.id=a.contact_id LEFT JOIN marketing_permissions p ON p.contact_id=c.id WHERE a.campaign_id=? ORDER BY c.id').all(campaignId);
 const suppressed=new Set();
 for(const r of db.prepare('SELECT c.email,c.archive,p.permitted FROM contacts c LEFT JOIN marketing_permissions p ON p.contact_id=c.id').all()){
  let a=null;try{a=r.archive?JSON.parse(r.archive):{}}catch{}
  const address=String(r.email??'').trim().toLowerCase();
  if(address&&(r.permitted===0||!a||a.dnd||a.doNotDisturb))suppressed.add(address);
 }
 const seen=new Set(),eligible=[],excluded=[];
 for(const r of rows){
 let archive=null;try{archive=r.archive?JSON.parse(r.archive):{}}catch{}
 const email=String(r.email??'').trim().toLowerCase();let reason=null;
 if(r.permitted!==1)reason='permission-not-recorded';
 else if(!archive||archive.dnd||archive.doNotDisturb)reason='do-not-disturb-or-unknown';
 else if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))reason='invalid-email';
 else if(suppressed.has(email))reason='address-suppressed';
 else if(!communicationAllowed(db,r.id,'email','marketing',email))reason='address-suppressed';
 else if(seen.has(email))reason='duplicate-email';
 if(reason)excluded.push({contactId:r.id,reason});else{seen.add(email);eligible.push({contactId:r.id})}
 }
 return {eligible,excluded,deliveryEnabled:false};
}

export function campaignList(db){
 return db.prepare('SELECT id,title,subject,created_at,state FROM campaign_drafts ORDER BY created_at DESC,id LIMIT 100').all();
}
export function campaignDetail(db,campaignId){
 const draft=db.prepare('SELECT id,title,subject,body,created_at,state FROM campaign_drafts WHERE id=?').get(id(campaignId));
 if(!draft)fail('Draft not found');
 const preview=previewCampaign(db,campaignId);
 const reasons={};for(const item of preview.excluded)reasons[item.reason]=(reasons[item.reason]??0)+1;
 return {...draft,eligibleCount:preview.eligible.length,excludedCount:preview.excluded.length,excludedReasons:reasons,deliveryEnabled:false};
}
export function reportingSummary(db){
 const stages=pipelineReport(db),closed=stages.filter(r=>r.stage==='won'||r.stage==='lost');
 const won=stages.find(r=>r.stage==='won'),closedCount=closed.reduce((n,r)=>n+r.count,0);
 return {stages,total:stages.reduce((n,r)=>n+r.count,0),open:stages.filter(r=>!['won','lost'].includes(r.stage)).reduce((n,r)=>n+r.count,0),won:won.count,closed:closedCount,winRate:closedCount?won.count/closedCount:null,contacts:db.prepare('SELECT count(*) n FROM contacts').get().n};
}
