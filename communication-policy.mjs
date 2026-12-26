// Shared restrictions for every CRM outbound path. No provider calls.
import {createHash} from 'node:crypto';
const exists=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const hash=email=>createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
export function migratePreferences(db){
 db.exec(`CREATE TABLE IF NOT EXISTS contact_preferences(
 contact_id TEXT PRIMARY KEY REFERENCES contacts(id),global_dnd INTEGER NOT NULL DEFAULT 0,
 email_dnd INTEGER NOT NULL DEFAULT 0,sms_dnd INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS contact_preference_audit(id INTEGER PRIMARY KEY,contact_id TEXT NOT NULL REFERENCES contacts(id),source TEXT NOT NULL,at INTEGER NOT NULL,previous TEXT NOT NULL,current TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS email_feedback(event_key TEXT PRIMARY KEY,address_hash TEXT NOT NULL,reason TEXT NOT NULL,received INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS email_feedback_lookup ON email_feedback(address_hash,reason);
 CREATE TABLE IF NOT EXISTS marketing_email_suppressions(address_hash TEXT PRIMARY KEY,at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS marketing_permission_audit(id INTEGER PRIMARY KEY,contact_id TEXT NOT NULL REFERENCES contacts(id),permitted INTEGER NOT NULL,at INTEGER NOT NULL);
 -- An address edit (including imports) cannot transfer consent. Keep prior
 -- evidence in the audit and never clear a withdrawal or address suppression.
 CREATE TRIGGER IF NOT EXISTS marketing_address_change AFTER UPDATE OF email ON contacts
 WHEN lower(trim(OLD.email))<>lower(trim(NEW.email)) BEGIN
 DELETE FROM marketing_permissions WHERE contact_id=NEW.id AND permitted=1;
 END;
 CREATE TRIGGER IF NOT EXISTS preference_marketing_insert AFTER INSERT ON marketing_permissions BEGIN
 INSERT INTO marketing_permission_audit(contact_id,permitted,at) VALUES(NEW.contact_id,NEW.permitted,NEW.recorded_at);
 END;
 CREATE TRIGGER IF NOT EXISTS preference_marketing_update AFTER UPDATE ON marketing_permissions BEGIN
 INSERT INTO marketing_permission_audit(contact_id,permitted,at) VALUES(NEW.contact_id,NEW.permitted,NEW.recorded_at);
 END;`);
 // Persist address-level withdrawals, including pre-migration data.
 for(const r of db.prepare("SELECT c.email,p.recorded_at FROM marketing_permissions p JOIN contacts c ON c.id=p.contact_id WHERE p.permitted=0 AND trim(c.email)<>''").all())
 db.prepare('INSERT OR IGNORE INTO marketing_email_suppressions VALUES(?,?)').run(hash(r.email),r.recorded_at);
}
export function preferences(db,id){
 const c=db.prepare('SELECT archive,email FROM contacts WHERE id=?').get(id);if(!c)throw Error('Contact not found');
 let a;try{a=c.archive?JSON.parse(c.archive):{}}catch{a=null}
 const p=exists(db,'contact_preferences')?db.prepare('SELECT * FROM contact_preferences WHERE contact_id=?').get(id):null;
 const providerBlock=!!(c.email&&exists(db,'email_feedback')&&db.prepare("SELECT 1 FROM email_feedback WHERE address_hash=? AND reason IN ('spam','hard_bounce')").get(hash(c.email)));
 const observed=a?.observedRestrictions;
 const flag=k=>{
  const value=a?.dndSettings?.[k];
  if(value==null||value===false)return false;
  // The only explicit negative state in a channel object is inactive.
  // Unknown, permanent and malformed restrictions fail closed.
  return String(value.status??value).trim().toLowerCase()!=='inactive';
 };
 return {providerBlock,global:!!p?.global_dnd,email:!!p?.email_dnd,sms:!!p?.sms_dnd,
   legacyGlobal:!a||!!a.dnd||!!a.doNotDisturb||!!observed?.global,
   legacyEmail:!!observed?.email||flag('Email')||flag('email')||flag('EMAIL'),
   legacySms:!!observed?.textMessages||flag('SMS')||flag('sms')||flag('Sms')};
}
export function setPreferences(db,id,input,source='owner',at=Date.now()){
 const before=preferences(db,id);
 if(!['global','email','sms'].every(k=>typeof input[k]==='boolean'))throw Error('Explicit preference decisions required');
 if(source==='workflow'&&['global','email','sms'].some(k=>before[k]&&!input[k]))throw Error('Workflows cannot remove DND');
 if(['global','email','sms'].every(k=>before[k]===input[k]))return before;
 db.prepare('INSERT INTO contact_preferences VALUES(?,?,?,?,?) ON CONFLICT(contact_id) DO UPDATE SET global_dnd=excluded.global_dnd,email_dnd=excluded.email_dnd,sms_dnd=excluded.sms_dnd,updated_at=excluded.updated_at').run(id,+input.global,+input.email,+input.sms,at);
 const after=preferences(db,id);
 db.prepare('INSERT INTO contact_preference_audit(contact_id,source,at,previous,current) VALUES(?,?,?,?,?)').run(id,source,at,JSON.stringify(before),JSON.stringify(after));
 return after;
}
export function rememberWithdrawal(db,id,at){
 if(!exists(db,'marketing_email_suppressions'))return;
 const c=db.prepare('SELECT email FROM contacts WHERE id=?').get(id);
 if(c?.email)db.prepare('INSERT OR IGNORE INTO marketing_email_suppressions VALUES(?,?)').run(hash(c.email),at);
}
export function communicationAllowed(db,id,channel,category='transactional',address){
 if(!id||!['email','sms'].includes(channel))return false;
 // Email opt-in is never SMS marketing consent.
 if(category==='marketing'&&channel!=='email')return false;
 if(exists(db,'contact_details')&&db.prepare('SELECT archived_at FROM contact_details WHERE contact_id=?').get(id)?.archived_at)return false;
 let p;try{p=preferences(db,id)}catch{return false}
 if((channel==='email'&&p.providerBlock)||p.global||p.legacyGlobal||p[channel]||p[channel==='email'?'legacyEmail':'legacySms'])return false;
 const c=db.prepare('SELECT email,phone FROM contacts WHERE id=?').get(id);
 const recipient=String(channel==='sms'&&category==='transactional'&&address!==undefined?address:c[channel==='email'?'email':'phone']??'').trim().toLowerCase();
 if(!recipient||(address!==undefined&&recipient!==String(address).trim().toLowerCase()))return false;
 if(category==='marketing'||category==='webcare-service'){
  if(category==='webcare-service' && (channel!=='email'||!exists(db,'marketing_email_suppressions')))return false;
  if(!exists(db,'marketing_permissions')||(category==='marketing' && db.prepare('SELECT permitted FROM marketing_permissions WHERE contact_id=?').get(id)?.permitted!==1))return false;
  // A visible stop tag can predate the address ledger. Never use its absence as permission.
  if(category==='marketing'&&exists(db,'contact_tag_links')&&db.prepare(`
    SELECT 1 FROM contacts c JOIN contact_tag_links l ON l.contact_id=c.id
    JOIN contact_tags_catalog t ON t.id=l.tag_id
    WHERE lower(trim(c.email))=? AND lower(trim(t.name)) IN ('email stop','dnd','unsubscribe','unsubscribed') LIMIT 1
  `).get(recipient))return false;
  if(channel==='email'&&exists(db,'marketing_email_suppressions')&&db.prepare('SELECT 1 FROM marketing_email_suppressions WHERE address_hash=?').get(hash(recipient)))return false;
  if(channel==='email'&&db.prepare('SELECT 1 FROM contacts c JOIN marketing_permissions p ON p.contact_id=c.id WHERE lower(trim(c.email))=? AND p.permitted=0').get(recipient))return false;
 }
 return true;
}
