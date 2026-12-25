// Offline contact-only reconciliation. No live database, app startup, sales conversion,
// message ingestion, consent grants or delivery. Use a private tmpfs TMPDIR.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stageMissing } from './migration-hold.mjs';
import { communicationAllowed } from './communication-policy.mjs';
import assert from 'node:assert/strict';

const hash = data => createHash('sha256').update(data).digest('hex');
const norm = s => (s??'').trim().toLowerCase();
const tel = s => String(s??'').replace(/\D/g,'').replace(/^00/,'').replace(/^0/,'44');
const tags = a => a.map(norm).sort();
const equalSet = (a,b) => assert.deepEqual([...a].sort(),[...b].sort());
const flags = ['global','email','textMessages','callsVoicemail','GBP','inboundCallsAndSMS'];

function audit(db,src) {
  assert.equal(src.scope,'contact-reconciliation-only');
  assert(!('opportunities' in src || 'pipelines' in src));
  const {contacts,locationId,dnd,expectedMissing}=src;
  const source=new Map(contacts.map(c=>[c.id,c]));
  equalSet(source.keys(),Object.keys(dnd));
  const all = sql => db.prepare(sql).all();
  const count = t => db.prepare('SELECT count(*) n FROM '+t).get().n;
  const check = () => {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(all('PRAGMA foreign_key_check').length,0);
  };
  check();
  const current=all('SELECT * FROM contacts');
  const linked=current.filter(r=>r.source_id);
  const plan=stageMissing(db,contacts,locationId);
  equalSet(plan.missing,expectedMissing);
  let global=0, heldChannels=0, archivedNotes=0, archivedTasks=0, archivedValues=0;
  const noteIds=new Set(), taskIds=new Set(), fieldIds=new Set();
  for (const [id,c] of source) {
    const f=dnd[id];
    assert(flags.every(k=>typeof f?.[k]==='boolean'));
    assert.deepEqual(c.observedRestrictions,f);
    assert.equal(c.dnd,f.global);
    global+=Number(f.global);
    heldChannels+=flags.slice(1).filter(k=>f[k]).length;
  }
  for(const c of linked) {
    const s=source.get(c.source_id), original=JSON.parse(c.archive);
    assert.equal(original.id??original._id,c.source_id);
    assert.equal(norm(s.email),norm(c.email));
    assert.equal(tel(s.phone),tel(c.phone));
    assert.deepEqual(tags(s.tags),tags(JSON.parse(c.tags)));
    for(const [key,seen] of [['notes',noteIds],['tasks',taskIds]]) {
      assert(Array.isArray(original[key]));
      for(const item of original[key]) {
        assert.equal(item.contactId,c.source_id);
        assert(item.id && !seen.has(item.id));
        seen.add(item.id);
      }
    }
    archivedNotes+=original.notes.length;
    archivedTasks+=original.tasks.length;
    assert(Array.isArray(original.customFields));
    for (const item of original.customFields) {
      assert(item.id && Object.hasOwn(item,'value'));
      fieldIds.add(item.id); archivedValues++;
    }
  }
  // Fingerprint every original row, including opaque archives, and all queue tables.
  // New records may have metadata, preference and preference audit rows only.
  const beforeIds=new Set(current.map(x=>x.id));
  const digest=()=>{
    const h=createHash('sha256');
    for(const {name} of all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")){
      h.update(JSON.stringify(name));
      for(const row of db.prepare('SELECT * FROM "'+name.replaceAll('"','""')+'"').iterate()){
        if(name==='contacts' && !beforeIds.has(row.id))continue;
        if(['contact_details','contact_preferences','contact_preference_audit'].includes(name)
           && !beforeIds.has(row.contact_id))continue;
        h.update(JSON.stringify(row));
      }
    }
    return h.digest('hex');
  };
  const baseline=digest();
  const apply=rows=>stageMissing(db,rows,locationId,stageMissing(db,rows,locationId));
  if(plan.missing.length) {
    const copy=source.get(plan.missing[0]);
    const bad=[...contacts,{...copy,id:'invalid_duplicate_fixture'}];
    assert.throws(()=>apply(bad),/possible duplicate/);
    assert.equal(count('contacts'),current.length);
    assert.equal(digest(),baseline);
  }
  const first=stageMissing(db,contacts,locationId,plan);
  assert.equal(first.added,expectedMissing.length);
  const changes=()=>db.prepare('SELECT total_changes() n').get().n;
  const checkpoint=changes();
  assert.equal(apply(contacts).added,0);
  assert.equal(changes(),checkpoint);
  const after=all('SELECT id,source_id,tags FROM contacts WHERE source_id IS NOT NULL');
  equalSet(after.map(c=>c.source_id),source.keys());
  for(const row of after){
    const f=dnd[row.source_id];
    for(const channel of ['email','sms']){
      assert(!communicationAllowed(db,row.id,channel,'marketing'));
      if(expectedMissing.includes(row.source_id)||f.global||f[channel==='email'?'email':'textMessages'])
        for(const purpose of ['transactional','webcare-service'])
          assert(!communicationAllowed(db,row.id,channel,purpose));
    }
  }
  const listResults=[];
  for(const list of Object.values(src.lists)){
    const negative=list.rule==='Tag Is not non-medical AND DND all Disabled';
    assert(negative||/^Tag Is [^ ]+$/.test(list.rule));
    const members=after.filter(r=>{
      const t=tags(JSON.parse(r.tags));
      return negative?!t.includes('non-medical')&&!dnd[r.source_id].global:t.includes(list.rule.slice(7));
    });
    equalSet(members.map(c=>c.source_id),list.sourceIds);
    listResults.push({source:members.length,afterInsertHolds:members.filter(c=>!negative||!expectedMissing.includes(c.source_id)).length});
  }
  assert.equal(count('contacts'),current.length+first.added);
  assert.equal(digest(),baseline);
  check();
  return {scope:src.scope,existing:current.length,linked:linked.length,added:first.added,
    total:count('contacts'),replayWrites:0,rollbackTest:!!first.added,global,heldChannels,
    preserved:{archivedNotes,archivedTasks,archivedValues,distinctFields:fieldIds.size},
    listResults,sourceHistoryVerified:false};
}

export function rehearseContacts(file,fileHash,input,inputHash){
  for(const suffix of ['-wal','-shm','-journal'])assert(!existsSync(file+suffix));
  const bytes=readFileSync(file),data=readFileSync(input);
  assert.equal(hash(bytes),fileHash);assert.equal(hash(data),inputHash);
  const dir=mkdtempSync(join(tmpdir(),'reconcile-'));
  let db;
  try{
    const path=join(dir,'copy.sqlite');
    writeFileSync(path,bytes,{mode:0o600,flag:'wx'});
    db=new DatabaseSync(path);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY');
    const result=audit(db,JSON.parse(data));
    assert.equal(hash(readFileSync(file)),fileHash);
    return result;
  } finally {try{db?.close()}finally{rmSync(dir,{recursive:true,force:true})}}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{console.log(JSON.stringify(rehearseContacts(...process.argv.slice(2))))}
  catch(e){console.error('Contact rehearsal failed, line',e.stack?.match(/migration-contact-rehearsal.mjs:(\d+)/)?.[1]??'unknown');process.exitCode=1}
}
