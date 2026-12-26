import {randomUUID} from 'node:crypto';
import {writeMarketingPermission} from './growth.mjs';
import {atomic} from './store.mjs';
import {enqueue} from './native-outbox.mjs';
import {communicationAllowed,preferences} from './communication-policy.mjs';
import {listConversations} from './conversations.mjs';
const fail=m=>{throw Error(m)};
const has=(db,t)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const parsed=(v,d={})=>{try{return JSON.parse(v)??d}catch{return d}};
const str=(v,n=200)=>{if(typeof v!=='string'||v.length>n||/[\x00-\x1f]/.test(v))fail('Invalid contact field');return v.trim()};
const nameKey=t=>String(t??'').trim().toLowerCase();
const tagsJson=c=>{const t=parsed(c.tags,[]);return Array.isArray(t)?t.filter(x=>typeof x==='string'):[]};
const assertId=id=>{if(typeof id!=='string'||!id||id.length>160)fail('Invalid contact reference');return id};
const read=(db,id)=>db.prepare('SELECT * FROM contacts WHERE id=?').get(assertId(id))||fail('Contact not found');
const meta=(db,id)=>db.prepare('SELECT * FROM contact_details WHERE contact_id=?').get(id);
export const contactArchived=(db,id)=>has(db,'contact_details')&&!!db.prepare('SELECT archived_at FROM contact_details WHERE contact_id=?').get(id)?.archived_at;
const cleanTags="json_each(CASE WHEN json_valid(NEW.tags) AND json_type(NEW.tags)='array' THEN NEW.tags ELSE '[]' END)";
const uid="lower(hex(randomblob(16)))",clock="CAST(unixepoch('subsec')*1000 AS INTEGER)";
export function migrateContacts(db){
 db.exec(`CREATE TABLE IF NOT EXISTS contact_details(contact_id TEXT PRIMARY KEY REFERENCES contacts(id), first_name TEXT,last_name TEXT,company TEXT,custom_fields TEXT,created_at INTEGER,updated_at INTEGER,archived_at INTEGER,revision INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS contact_tags_catalog(id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE UNIQUE,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS contact_tag_links(contact_id TEXT NOT NULL REFERENCES contacts(id),tag_id TEXT NOT NULL REFERENCES contact_tags_catalog(id),PRIMARY KEY(contact_id,tag_id));
 CREATE INDEX IF NOT EXISTS contact_tag_members ON contact_tag_links(tag_id,contact_id);
 CREATE TABLE IF NOT EXISTS contact_tag_aliases(name TEXT PRIMARY KEY COLLATE NOCASE,tag_id TEXT NOT NULL REFERENCES contact_tags_catalog(id));
 CREATE TABLE IF NOT EXISTS contact_profile_audit(id INTEGER PRIMARY KEY,contact_id TEXT NOT NULL REFERENCES contacts(id),operation TEXT NOT NULL,at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS contact_tag_rename_guard(id INTEGER PRIMARY KEY CHECK(id=1));
 CREATE TABLE IF NOT EXISTS conversation_read_state(conversation_id TEXT PRIMARY KEY REFERENCES conversations(id),read_at INTEGER NOT NULL,message_id TEXT NOT NULL);
 `);
 // Existing imported records are preserved verbatim; backfill relationships without historical events.
 atomic(db,()=>{
  const add=db.prepare('INSERT OR IGNORE INTO contact_tags_catalog VALUES(?,?,?)'),link=db.prepare('INSERT OR IGNORE INTO contact_tag_links VALUES(?,?)');
  for(const c of db.prepare('SELECT id,tags,archive,source_id FROM contacts').all()){
   const a=parsed(c.archive);const date=a.dateAdded??a.createdAt;const t=typeof date==='number'?date:Date.parse(date??'');
   db.prepare('INSERT OR IGNORE INTO contact_details(contact_id,created_at) VALUES(?,?)').run(c.id,Number.isSafeInteger(t)&&t>0?t:null);
   for(const n of tagsJson(c)){if(!n.trim())continue;const old=tagByName(db,n);if(!old)add.run(randomUUID(),n.trim(),Date.now());const tag=tagByName(db,n);if(tag)link.run(c.id,tag.id)}
  }
 });
 const newIds=`SELECT DISTINCT COALESCE(a.tag_id,t.id) AS id FROM ${cleanTags} j LEFT JOIN contact_tag_aliases a ON a.name=trim(j.value) COLLATE NOCASE LEFT JOIN contact_tags_catalog t ON t.name=trim(j.value) COLLATE NOCASE WHERE j.type='text' AND trim(j.value)<>''`;
 const sync=(mode)=>`CREATE TRIGGER IF NOT EXISTS contacts_tag_sync_${mode} AFTER ${mode==='insert'?'INSERT':'UPDATE OF tags'} ON contacts ${mode==='update'?'WHEN OLD.tags IS NOT NEW.tags':''} BEGIN
 INSERT OR IGNORE INTO contact_tags_catalog SELECT ${uid},trim(j.value),${clock} FROM ${cleanTags} j WHERE j.type='text' AND trim(j.value)<>'' AND NOT EXISTS(SELECT 1 FROM contact_tag_aliases a WHERE a.name=trim(j.value) COLLATE NOCASE);
 INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data)
 SELECT ${uid},'contact.tag_added','contacts',NEW.id,${clock},${uid},json_object('tagId',s.id) FROM (${newIds}) s
 WHERE s.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM contact_tag_links l WHERE l.contact_id=NEW.id AND l.tag_id=s.id) AND NOT EXISTS(SELECT 1 FROM contact_tag_rename_guard) AND ${mode==='insert'?'NEW.source_id IS NULL':'OLD.archive IS NEW.archive'};
 INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data)
 SELECT ${uid},'contact.tag_removed','contacts',NEW.id,${clock},${uid},json_object('tagId',tag_id) FROM contact_tag_links WHERE contact_id=NEW.id AND tag_id NOT IN (${newIds}) AND NOT EXISTS(SELECT 1 FROM contact_tag_rename_guard) AND ${mode==='insert'?'NEW.source_id IS NULL':'OLD.archive IS NEW.archive'};
 DELETE FROM contact_tag_links WHERE contact_id=NEW.id AND tag_id NOT IN (${newIds});
 INSERT OR IGNORE INTO contact_tag_links SELECT NEW.id,id FROM (${newIds}) WHERE id IS NOT NULL; END;`;
 db.exec(sync('insert')+sync('update'));
 db.exec(`CREATE TRIGGER IF NOT EXISTS contacts_meta_new AFTER INSERT ON contacts BEGIN INSERT OR IGNORE INTO contact_details(contact_id,created_at) VALUES(NEW.id,CASE WHEN NEW.source_id IS NULL THEN ${clock} ELSE NULL END); END;
 CREATE TRIGGER IF NOT EXISTS contacts_meta_changed AFTER UPDATE OF name,email,phone ON contacts WHEN OLD.name IS NOT NEW.name OR OLD.email IS NOT NEW.email OR OLD.phone IS NOT NEW.phone BEGIN UPDATE contact_details SET revision=revision+1,updated_at=${clock} WHERE contact_id=NEW.id; END;`);
}
function tagByName(db,n){return db.prepare('SELECT * FROM contact_tags_catalog WHERE name=? COLLATE NOCASE OR id=(SELECT tag_id FROM contact_tag_aliases WHERE name=? COLLATE NOCASE)').get(String(n).trim(),String(n).trim())}
export function canonicalTag(db,n){return has(db,'contact_tags_catalog')?tagByName(db,n)?.name||n:n}
export function tagsEqual(db,a,b){return nameKey(canonicalTag(db,a))===nameKey(canonicalTag(db,b))}
export function listTags(db){return db.prepare('SELECT t.id,t.name,count(l.contact_id) count FROM contact_tags_catalog t LEFT JOIN contact_tag_links l ON l.tag_id=t.id GROUP BY t.id ORDER BY t.name COLLATE NOCASE').all()}
function tagName(v){const n=str(v,100);if(!n)fail('Tag name required');return n}
// Resolve stable IDs before writing, so any invalid selection rolls back the entire request.
function selectedTags(db,ids){
 if(!Array.isArray(ids)||ids.length>500)fail('Choose up to 500 tags');
 const lookup=db.prepare('SELECT name FROM contact_tags_catalog WHERE id=?');
 return [...new Set(ids)].map(id=>lookup.get(assertId(id))?.name||fail('Tag not found'));
}
function updateTags(db,c,add,remove,at){
 if(!add.length&&!remove.length)return false;
 const old=tagsJson(c);
 const key=n=>nameKey(canonicalTag(db,n));
 const removed=new Set(remove.map(key));
 const next=old.filter(n=>!removed.has(key(n)));
 const retained=new Set(next.map(key));
 const added=add.filter(n=>!retained.has(key(n)));
 const audit=db.prepare('INSERT INTO contact_profile_audit(contact_id,operation,at) VALUES(?,?,?)');
 if(next.length===old.length&&!added.length)return false;
 if(next.length!==old.length)audit.run(c.id,'tag_remove',at);
 if(added.length)audit.run(c.id,'tag_assign',at);
 db.prepare('UPDATE contacts SET tags=? WHERE id=?').run(JSON.stringify([...next,...added]),c.id);
 return true;
}
export function tagAction(db,p,at=Date.now()){
 return atomic(db,()=>{
  if(p.action==='create'){const n=tagName(p.name);if(tagByName(db,n))fail('Tag already exists');const id=randomUUID();db.prepare('INSERT INTO contact_tags_catalog VALUES(?,?,?)').run(id,n,at);return {id,name:n}}
  if(p.action==='rename'){
   const t=db.prepare('SELECT * FROM contact_tags_catalog WHERE id=?').get(p.id);if(!t)fail('Tag not found');
   const n=tagName(p.name),other=tagByName(db,n);if(other&&other.id!==t.id)fail('Tag already exists');if(n===t.name)return t;
   db.prepare('INSERT INTO contact_tag_rename_guard VALUES(1)').run();
   if(has(db,'workflow_mutation_guard'))db.prepare('INSERT OR IGNORE INTO workflow_mutation_guard VALUES(1)').run();
   db.prepare('INSERT OR IGNORE INTO contact_tag_aliases VALUES(?,?)').run(t.name,t.id);
   db.prepare('UPDATE contact_tags_catalog SET name=? WHERE id=?').run(n,t.id);
   for(const c of db.prepare('SELECT c.id,c.tags FROM contacts c JOIN contact_tag_links l ON l.contact_id=c.id WHERE l.tag_id=?').all(t.id)){
    const names=[...new Set(tagsJson(c).map(x=>tagsEqual(db,x,n)?n:x))];
    db.prepare('UPDATE contacts SET tags=? WHERE id=?').run(JSON.stringify(names),c.id);
   }
   if(has(db,'marketing_lists'))db.prepare('UPDATE marketing_lists SET tag=? WHERE tag=? COLLATE NOCASE').run(n,t.name);
   db.prepare('DELETE FROM contact_tag_rename_guard').run();if(has(db,'workflow_mutation_guard'))db.prepare('DELETE FROM workflow_mutation_guard').run();return {id:t.id,name:n};
  }
  if(!['assign','remove'].includes(p.action)||!Array.isArray(p.contactIds)||!p.contactIds.length||p.contactIds.length>500)fail('Choose up to 500 contacts and a tag');
  const names=selectedTags(db,p.tagIds??[p.id]);
  if(!names.length)fail('Select at least one tag');
  for(const id of new Set(p.contactIds)){
   const c=read(db,id);
   if(contactArchived(db,id))fail('Restore archived contacts before tagging');
   updateTags(db,c,p.action==='assign'?names:[],p.action==='remove'?names:[],at);
  }
  return {ok:true};
 });
}
function display(db,c){
 const m=meta(db,c.id)||{},a=parsed(c.archive);
 const importedFirst=typeof a.firstName==='string'?a.firstName:'',importedLast=typeof a.lastName==='string'?a.lastName:'';
 const [first,...rest]=c.name.split(/\s+/);
 const f=m.first_name??importedFirst,l=m.last_name??importedLast;
 const exact=[f,l].filter(Boolean).join(' ')===c.name;
 const fields=Object.create(null);
 if(Array.isArray(a.customFields))for(const x of a.customFields){const k=x?.name??x?.id;if(typeof k==='string'&&k.length<=100&&['string','number','boolean'].includes(typeof x.value))fields[k]=String(x.value)}
 else if(a.customFields&&typeof a.customFields==='object')for(const [k,v] of Object.entries(a.customFields)){if(k.length<=100&&['string','number','boolean'].includes(typeof v))fields[k]=String(v)}
 const stored=m.custom_fields?parsed(m.custom_fields):fields;
 return {id:c.id,name:c.name,email:c.email,phone:c.phone,tags:tagsJson(c).map(x=>canonicalTag(db,x)),firstName:exact?f:first,lastName:exact?l:rest.join(' '),company:m.company??a.companyName??a.businessName??'',customFields:stored,createdAt:m.created_at??null,updatedAt:m.updated_at??null,archivedAt:m.archived_at??null,revision:m.revision??0};
}
const phoneKey=p=>String(p??'').replace(/\D/g,'').replace(/^00/,'');
const emailKey=e=>String(e??'').trim().toLowerCase();
function validFields(p){
 const firstName=str(p.firstName??'',100),lastName=str(p.lastName??'',100),name=[firstName,lastName].filter(Boolean).join(' ');if(!name)fail('Enter a first or last name');
 const email=emailKey(str(p.email??'',254)),phone=str(p.phone??'',40),company=str(p.company??'',200);
 if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail('Enter a valid email');
 if(phone&&(!/^\+?[0-9().\s-]+$/.test(phone)||phoneKey(phone).length<7||phoneKey(phone).length>15))fail('Enter a valid phone number');
 const src=p.customFields??{};if(!src||typeof src!=='object'||Array.isArray(src)||Object.keys(src).length>50)fail('Invalid custom fields');const custom=Object.create(null);
 for(const [key,value] of Object.entries(src)){const k=str(key,100);if(Object.keys(custom).some(key=>nameKey(key)===nameKey(k)))fail('Duplicate custom field name');if(!k||['__proto__','constructor','prototype'].includes(k))fail('Invalid custom field name');custom[k]=str(value,1000)}
 return {firstName,lastName,name,email,phone,company,custom};
}
const any=(db,table,where,id)=>has(db,table)&&!!db.prepare('SELECT 1 FROM '+table+' WHERE '+where+' LIMIT 1').get(id);
function pinnedIdentity(db,id){return any(db,'stripe_billing_customers','contact_id=?',id)||any(db,'stripe_billing_records','contact_id=?',id)||any(db,'payment_subscriptions',"contact_id=? AND provider='stripe'",id)}
export function saveContact(db,p,at=Date.now()){
 const v=validFields(p);
 return atomic(db,()=>{
  const prior=p.id?read(db,p.id):null,m=prior?meta(db,prior.id):null,id=prior?.id||randomUUID();
  if(prior&&(!Number.isSafeInteger(p.revision)||p.revision!==(m?.revision??0)||contactArchived(db,id)))fail('Contact changed or archived; refresh');
  if(prior&&emailKey(prior.email)!==v.email&&pinnedIdentity(db,id))fail('Email is linked to Stripe billing. Reconcile the Stripe customer before changing it.');
  const other=db.prepare('SELECT id,email,phone FROM contacts WHERE id<>?').all(id);
  if(other.some(c=>(v.email&&(!prior||v.email!==emailKey(prior.email))&&emailKey(c.email)===v.email)||(v.phone&&(!prior||phoneKey(v.phone)!==phoneKey(prior.phone))&&phoneKey(c.phone)===phoneKey(v.phone))))fail('Duplicate email or phone; open the existing record instead');
  const changed=!prior||prior.name!==v.name||prior.email!==v.email||prior.phone!==v.phone;
  if(prior)db.prepare('UPDATE contacts SET name=?,email=?,phone=? WHERE id=?').run(v.name,v.email,v.phone,id);
  else db.prepare("INSERT INTO contacts(id,name,email,phone,tags) VALUES(?,?,?,?,'[]')").run(id,v.name,v.email,v.phone);
  db.prepare(`INSERT INTO contact_details(contact_id,first_name,last_name,company,custom_fields,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,1)
   ON CONFLICT(contact_id) DO UPDATE SET first_name=excluded.first_name,last_name=excluded.last_name,company=excluded.company,custom_fields=excluded.custom_fields,updated_at=excluded.updated_at,revision=contact_details.revision+1`).run(id,v.firstName,v.lastName,v.company,JSON.stringify(v.custom),prior?null:at,at);
  // Commit the decision with the contact before the outbox worker sees contact.created.
  if(p.emailConsent!==undefined){
   const decision=p.emailConsent;
   if(!v.email||!decision||emailKey(decision.address)!==v.email)fail('Confirm consent for the current email address');
   const current=db.prepare('SELECT permitted FROM marketing_permissions WHERE contact_id=?').get(id);
   if(current?.permitted===0&&decision.permitted===true)fail('A previous withdrawal requires separate review');
   if(typeof decision.permitted!=='boolean'||!str(decision.evidence,500))fail('Record how and when the contact gave or withdrew consent');
   if(other.some(c=>emailKey(c.email)===v.email)&&decision.permitted)fail('Resolve the duplicate email before recording consent');
   writeMarketingPermission(db,id,decision.permitted,decision.evidence,at);
  }
  // Apply only the owner's changes. Preserve any unrelated workflow tags added while editing.
  const add=selectedTags(db,p.addTags??[]),remove=selectedTags(db,p.removeTags??[]);
  if(add.some(t=>remove.includes(t)))fail('Conflicting tag changes');
  const tagged=updateTags(db,read(db,id),add,remove,at);
  if(prior&&!changed&&!tagged)enqueue(db,{eventId:randomUUID(),eventType:'contact.updated',schemaVersion:1,createdAt:at,sourceModule:'contacts',recordId:id,correlationId:randomUUID(),data:{}});
  db.prepare('INSERT INTO contact_profile_audit(contact_id,operation,at) VALUES(?,?,?)').run(id,prior?'edited':'created',at);
  return display(db,read(db,id));
 });
}
export function archiveContact(db,p,at=Date.now()){
 return atomic(db,()=>{const c=read(db,p.id),m=meta(db,c.id);if(!m||p.revision!==m.revision)fail('Contact changed; refresh');
 const arch=p.action==='archive';if(!arch&&p.action!=='restore'||p.confirmation!==(arch?'ARCHIVE':'RESTORE'))fail('Explicit confirmation required');
 if(arch===!!m.archived_at)fail('Contact state changed; refresh');
 if(arch){
  if(any(db,'payment_subscriptions',"contact_id=? AND active_snapshot=1",c.id)||any(db,'stripe_billing_records',"contact_id=? AND status NOT IN ('paid','void','canceled','uncollectible','expired','abandoned')",c.id)||any(db,'opportunities',"contact_id=? AND stage NOT IN ('won','lost')",c.id)||db.prepare("SELECT 1 FROM bookings WHERE contact_id=? AND state IN ('confirmed','pending') AND ends>?").get(c.id,at)||any(db,'crm_automation_jobs',"contact_id=? AND state IN ('held','pending','sending')",c.id)||any(db,'workflow_enrolments',"contact_id=? AND state IN ('running','waiting','waiting_email')",c.id)||any(db,'billing_notice_jobs',"contact_id=? AND state IN ('awaiting_event','pending','sending')",c.id))fail('Resolve active billing, bookings, opportunities or automation before archiving');
 }
 db.prepare('UPDATE contact_details SET archived_at=?,updated_at=?,revision=revision+1 WHERE contact_id=?').run(arch?at:null,at,c.id);
 db.prepare('INSERT INTO contact_profile_audit(contact_id,operation,at) VALUES(?,?,?)').run(c.id,p.action,at);return display(db,read(db,c.id))});
}
export function contactList(db,{q='',offset=0,tag='',listId='',archived=false}={}){
 const needle=String(q??'').trim().toLowerCase().slice(0,200);offset=Math.max(0,Math.min(Number.MAX_SAFE_INTEGER,parseInt(offset)||0));
 const list=listId?db.prepare('SELECT * FROM marketing_lists WHERE id=?').get(listId):null;if(listId&&!list)fail('Smart List not found');
 const entry=list&&has(db,'marketing_list_rules')?db.prepare('SELECT definition FROM marketing_list_rules WHERE list_id=?').get(listId):null;
 const tree=entry?validateRules(JSON.parse(entry.definition)):null;
 if(tree)list.stage='';
 const where=['d.archived_at IS '+(archived?'NOT ':'')+'NULL'],args=[];
 for(const id of [tag,list?.tag?tagByName(db,list.tag)?.id||'missing':null]){
  if(!id)continue;
  where.push('EXISTS(SELECT 1 FROM contact_tag_links l WHERE l.contact_id=c.id AND l.tag_id=?)');
  args.push(id);
 }
 if(list?.stage){
  where.push('EXISTS(SELECT 1 FROM opportunities o WHERE o.contact_id=c.id AND o.stage=?)');
  args.push(list.stage);
 }
 if(list?.search){
  where.push('(instr(lower(c.name),lower(?)) OR instr(lower(c.email),lower(?)))');
  args.push(list.search,list.search);
 }
 const from=' FROM contacts c LEFT JOIN contact_details d ON d.contact_id=c.id WHERE '+where.join(' AND ');
 const sql='SELECT c.*'+from+' ORDER BY c.name COLLATE NOCASE,c.id';
 if(!needle&&!tree){
  const {total}=db.prepare('SELECT count(*) total'+from).get(...args);
  const contacts=db.prepare(sql+' LIMIT 50 OFFSET ?').all(...args,offset).map(c=>display(db,c));
  return {contacts,total,offset};
 }
 // Imported custom fields have multiple formats. Search their display values,
 // never the full archive (which includes private notes and unrelated metadata).
 const contacts=[];
 let total=0;
 for(const c of db.prepare(sql).iterate(...args)){
  if(tree&&!matchesRules(db,c.id,tree))continue;
  const d=display(db,c);
  if(needle&&![d.name,d.email,d.phone,d.company,...d.tags,...Object.values(d.customFields)].some(x=>String(x).toLowerCase().includes(needle)))continue;
  if(total++>=offset&&contacts.length<50)contacts.push(d);
 }
 return {contacts,total,offset};
}
export function contactDetail(db,id){
 const c=read(db,id),a=parsed(c.archive),d=display(db,c),list=listConversations(db,'',id,0);
 const rows=(table,sql)=>has(db,table)?db.prepare(sql).all(id):[];
 return {...d,tagIds:rows('contact_tag_links','SELECT tag_id FROM contact_tag_links WHERE contact_id=?').map(t=>t.tag_id),
 emailAllowed:communicationAllowed(db,id,'email'),marketingAllowed:communicationAllowed(db,id,'email','marketing'),
 notes:Array.isArray(a.notes)?a.notes:[],tasks:Array.isArray(a.tasks)?a.tasks:[],dnd:a.dnd,preferences:preferences(db,id),
 preferenceHistory:rows('contact_preference_audit','SELECT source,at,current FROM contact_preference_audit WHERE contact_id=? ORDER BY id DESC LIMIT 30'),
 conversations:list.total,threads:list.threads,marketingConsent:has(db,'marketing_permissions')?db.prepare('SELECT permitted,recorded_at FROM marketing_permissions WHERE contact_id=?').get(id)||null:null,
 appointments:rows('bookings','SELECT id,starts,ends,state FROM bookings WHERE contact_id=? ORDER BY starts DESC LIMIT 100'),
 opportunities:rows('opportunities','SELECT id,title,stage,amount_minor FROM opportunities WHERE contact_id=? ORDER BY updated_at DESC LIMIT 100'),
 subscriptions:rows('payment_subscriptions',"SELECT id,product,status,amount_minor,currency,interval,period_end FROM payment_subscriptions WHERE contact_id=? ORDER BY period_end DESC LIMIT 100"),
 billing:rows('stripe_billing_records','SELECT id,kind,mode,description,amount_minor,currency,status,created_at FROM stripe_billing_records WHERE contact_id=? ORDER BY created_at DESC LIMIT 100'),
 workflows:rows('workflow_enrolments','SELECT e.id,w.name,e.version,e.state,e.created_at,e.updated_at FROM workflow_enrolments e JOIN workflow_graphs w ON w.id=e.workflow_id WHERE e.contact_id=? ORDER BY e.updated_at DESC LIMIT 100'),
 steps:rows('workflow_logs',`SELECT w.name,e.version,l.at,l.step,l.state,l.reason FROM workflow_logs l
   JOIN workflow_enrolments e ON e.id=l.enrolment_id JOIN workflow_graphs w ON w.id=e.workflow_id
   WHERE e.contact_id=? ORDER BY l.at DESC,l.id DESC LIMIT 100`),
 jobs:rows('crm_automation_jobs','SELECT trigger,state,due_at FROM crm_automation_jobs WHERE contact_id=? ORDER BY due_at DESC LIMIT 100'),
 activity:rows('contact_profile_audit','SELECT operation,at FROM contact_profile_audit WHERE contact_id=? ORDER BY id DESC LIMIT 100'),
 events:rows('native_outbox',"SELECT type,created_at,status FROM native_outbox WHERE record_id=? AND source IN ('contacts','conversations') ORDER BY created_at DESC LIMIT 100")
 };
}

// A single bounded predicate tree serves Contacts, campaign preview and dispatch.
const dateFields=['created','appointmentDate','messageDate'];
const fields=['name','email','phone','firstName','lastName','company','custom','tag','stage','search',
 'subscription','product','payment','appointment','channel','direction','consent','globalDnd',...dateFields];
export function validateRules(tree){
 let nodes=0;
 function check(r,depth){
  if(!r||typeof r!=='object'||++nodes>40||depth>4)fail('Invalid or excessive list rules');
  if('rules' in r){
   if(!['all','any'].includes(r.join)||!Array.isArray(r.rules)||!r.rules.length)fail('Add a rule to every group');
   return {join:r.join,rules:r.rules.map(child=>check(child,depth+1))};
  }
  if(!fields.includes(r.field))fail('Unknown list field');
  const value=str(r.value,200),key=r.field==='custom'?str(r.key,100):'';
  if(!value||(r.field==='custom'&&!key))fail('Enter the field and value');
  if(dateFields.includes(r.field)){
   const date=new Date(value);
   if(!['on','before','after'].includes(r.op)||!Number.isFinite(+date)||date.toISOString().slice(0,10)!==value)fail('Choose a valid date');
  }else if(!['is','contains','is not'].includes(r.op))fail('Invalid comparison');
  return {field:r.field,op:r.op,value,key};
 }
 return check(tree,0);
}
export function matchesRules(db,id,tree){
 const d=display(db,read(db,id));
 if(d.archivedAt)return false;
 const column=sql=>db.prepare(sql).all(id).map(row=>row.v);
 const cache=new Map();
 function values(r){
  const k=r.field;
  if(k==='custom')return Object.hasOwn(d.customFields,r.key)?[d.customFields[r.key]]:[];
  if(cache.has(k))return cache.get(k);
  let v;
  switch(k){
   case 'tag': v=d.tags;break;
   case 'search': v=[d.name,d.email];break;
   case 'stage': v=column('SELECT stage v FROM opportunities WHERE contact_id=?');break;
   case 'subscription': v=column("SELECT status v FROM stripe_billing_records WHERE mode='live' AND kind='subscription' AND contact_id=?")
     .concat(column("SELECT status v FROM payment_subscriptions WHERE active_snapshot=1 AND contact_id=?"));break;
   case 'product': v=column('SELECT product v FROM payment_subscriptions WHERE active_snapshot=1 AND contact_id=?');break;
   case 'payment': v=column("SELECT status v FROM stripe_billing_records WHERE mode='live' AND kind='invoice' AND contact_id=?");break;
   case 'appointment': v=column('SELECT state v FROM bookings WHERE contact_id=?');break;
   case 'appointmentDate': v=column("SELECT starts v FROM bookings WHERE contact_id=? AND state='confirmed'");break;
   case 'messageDate':case 'channel':case 'direction':
    v=column('SELECT m.'+(k==='messageDate'?'sent_at':k)+' v FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id WHERE c.contact_id=?');break;
   case 'globalDnd': {
    const p=preferences(db,id);
    v=[p.global||p.legacyGlobal?'enabled':'disabled'];break;
   }
   case 'consent': v=[communicationAllowed(db,id,'email','marketing',d.email)?'allowed':'blocked'];break;
   case 'created': v=[d.createdAt];break;
   default: v=[d[k]];
  }
  cache.set(k,v);return v;
 }
 function test(r){
  if(r.rules)return r.join==='all'?r.rules.every(test):r.rules.some(test);
  const v=values(r).filter(x=>x!=null&&x!=='');
  if(dateFields.includes(r.field))return v.some(t=>{
   if(!Number.isSafeInteger(t)||!Number.isFinite(+new Date(t)))return false;
   const date=new Date(t).toISOString().slice(0,10);
   return r.op==='on'?date===r.value:r.op==='before'?date<r.value:date>r.value;
  });
  const equal=x=>r.field==='tag'?tagsEqual(db,x,r.value):nameKey(x)===nameKey(r.value);
  if(r.op==='is not')return (r.field==='tag'||v.length>0)&&!v.some(equal);
  return v.some(x=>r.op==='is'?equal(x):nameKey(x).includes(nameKey(r.value)));
 }
 return test(tree);
}
