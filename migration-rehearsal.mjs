// Offline only. node migration-rehearsal.mjs backup.sqlite SHA256 snapshot.json SHA256
// Use standalone, checkpointed files. Never pass a live database.
// Snapshot: {locationId,contacts,dnd,messages,pipelines,opportunities}.
// dnd is the private profile map keyed by source ID. No opt-in is inferred.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomic } from './store.mjs';
import { stageMissing, historicalWrites } from './migration-hold.mjs';
import { stagePipelines } from './migration-pipelines.mjs';
import { importConversations, archivedEmailId } from './conversations.mjs';
import { compareMessages } from './migration-message-audit.mjs';
import { setPreferences, communicationAllowed } from './communication-policy.mjs';

const check = (ok,reason) => { if (!ok) throw Error(reason); };
function verified(path,digest) {
  check(statSync(path).isFile(),'Expected regular file');
  const bytes = readFileSync(path);
  check(createHash('sha256').update(bytes).digest('hex') === digest,'Checksum mismatch');
  return bytes;
}
function integrity(db) {
  check(db.prepare('pragma integrity_check').get().integrity_check === 'ok' &&
    !db.prepare('pragma foreign_key_check').get(),'Invalid database');
}
function run(db,src) {
  const {contacts,locationId,dnd,messages} = src;
  check(Array.isArray(messages) && dnd && typeof dnd === 'object','Missing evidence');
  const before = db.prepare('SELECT * FROM contacts').all();
  const plan = stageMissing(db,contacts,locationId);
  const result = stageMissing(db,contacts,locationId,plan);
  const ids = new Map(db.prepare('SELECT source_id,id FROM contacts WHERE source_id IS NOT NULL').all()
    .map(c=>[c.source_id,c.id]));
  check(Object.keys(dnd).every(id=>ids.has(id)), 'Foreign profile');
  let unknown = 0, globalDnd = 0;
  atomic(db, () => historicalWrites(db, () => {
    for (const row of contacts) {
      const id = ids.get(row.id), flags = dnd[row.id];
      if (!flags || !['global','email','textMessages','callsVoicemail','GBP','inboundCallsAndSMS']
        .every(k=>typeof flags[k]==='boolean')) unknown++;
      if (flags?.global === true) globalDnd++;
      // Until separate consent review, quarantine every source record on this scratch copy.
      setPreferences(db,id,{global:true,email:true,sms:true},'isolated-rehearsal');
      for (const channel of ['email','sms']) for (const kind of ['transactional','marketing','webcare-service'])
        check(!communicationAllowed(db,id,channel,kind),'Unsafe preference');
    }
  }));
  const email = db.prepare('SELECT message_id FROM conversation_email_links WHERE internet_id=?');
  const seen = new Map(), messageIds = new Set();
  let attachmentRefs = 0;
  for (const m of messages) {
    check(!messageIds.has(m.id),'Consolidate duplicate messages before rehearsal');
    messageIds.add(m.id);
    const key = archivedEmailId(m);
    if (key) {
      check(!seen.has(key) && email.all(key).every(x=>x.message_id===m.id),'Email identity conflict');
      seen.set(key,m.id);
    }
    check(m.attachments == null || Array.isArray(m.attachments),'Invalid attachments');
    attachmentRefs += m.attachments?.length || 0;
  }
  const comparison = compareMessages(db,messages);
  const history = importConversations(db,messages,{insertOnly:true});
  const pipeline = stagePipelines(db,src);
  const contact = db.prepare('SELECT * FROM contacts WHERE id=?');
  check(before.every(c=>JSON.stringify(c)===JSON.stringify(contact.get(c.id))),'Existing contact changed');
  integrity(db);
  return {contactsAdded:result.added,independentOrUnlinked:before.filter(c=>!c.source_id).length,
    unknown,globalDnd,comparison,history,pipeline,attachmentRefs};
}
export function rehearse(file,hash,input,inputHash) {
  for (const suffix of ['-wal','-journal','-shm']) check(!existsSync(file+suffix),'Require standalone backup');
  const bytes = verified(file,hash), src = JSON.parse(verified(input,inputHash));
  const dir = mkdtempSync(join(tmpdir(),'crm-rehearsal-'));
  const path = join(dir,'copy.sqlite');
  let db;
  try {
    writeFileSync(path,bytes,{flag:'wx',mode:0o600});
    db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
    integrity(db);
    const first = run(db,src);
    const baseline = db.prepare('SELECT total_changes() n').get().n;
    const replay = run(db,src);
    check(db.prepare('SELECT total_changes() n').get().n===baseline,'Replay made changes');
    return {mode:'disposable rehearsal only',first,replay};
  } finally {
    try { db?.close(); } finally { rmSync(dir,{recursive:true,force:true}); }
  }
}
import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(rehearse(...process.argv.slice(2)))); }
  catch { console.error('Rehearsal failed. Inspect inputs privately.'); process.exitCode=1; }
}
