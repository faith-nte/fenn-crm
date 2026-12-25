// Offline only. Run with a private tmpfs TMPDIR, no network or workers.
// This tests the restored schema with generated deltas. It never certifies source parity.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { stageMissing } from './migration-hold.mjs';
import { importConversations } from './conversations.mjs';
import { stagePipelines } from './migration-pipelines.mjs';
import { setting } from './store.mjs';
import { communicationAllowed } from './communication-policy.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function probe(file, digest) {
  assert(file && digest && ['-wal','-shm','-journal'].every(x=>!existsSync(file+x)));
  const bytes = readFileSync(file);
  assert.equal(hash(bytes),digest);
  const dir = mkdtempSync(join(tmpdir(),'restore-probe-'));
  let db;
  try {
    const path = join(dir,'probe.sqlite');
    writeFileSync(path,bytes,{flag:'wx',mode:0o600});
    db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    const all = sql => db.prepare(sql).all();
    const verify = () => {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(all('PRAGMA foreign_key_check').length,0);
    };
    verify();
    const locationId = setting(db,'highLevelLocation');
    const linked = all('SELECT source_id AS id FROM contacts WHERE source_id IS NOT NULL')
      .map(({id})=>({id,locationId}));
    const generate = (n,fn) => Array.from({length:n},(_,i)=>fn(i));
    const delta = generate(5,i=>({id:'probe_c'+i,locationId,firstName:'Fixture '+i,email:'probe'+i+'@example.invalid',tags:[]}));
    const contacts = linked.concat(delta);
    const pipelines = [10,7,4,5,2,5].map((n,i)=>({id:'probe_p'+i,name:'Fixture '+i,
      stages:generate(n,j=>({id:'probe_s'+j,name:'Fixture '+j}))}));
    const opportunities = generate(24,i=>({id:'probe_o'+i,locationId,
      contactId:delta[i%5].id,pipelineId:pipelines[Math.floor(i/10)].id,
      pipelineStageId:'probe_s0',status:'open',monetaryValue:0}));
    const message = {id:'probe_m',locationId,contactId:delta[0].id,conversationId:'probe_t',
      dateAdded:12345,direction:'inbound',messageType:'TYPE_EMAIL',body:'fixture'};
    const history = rows=>importConversations(db,rows,{insertOnly:true});
    const stage = rows=>stagePipelines(db,{locationId,pipelines,opportunities:rows});
    const count = table=>db.prepare('SELECT count(*) AS n FROM '+table).get().n;
    const base = count('contacts'), messages = count('conversation_messages');
    // Stream existing data so the probe can also run on small staging machines.
    function fingerprint(staged=false) {
      const h = createHash('sha256');
      for (const {name} of all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")) {
        const table = '"'+name.replaceAll('"','""')+'"';
        const filter = {contacts:"source_id IS NULL OR source_id NOT GLOB 'probe_c*'",
          conversations:"id <> 'probe_t'",conversation_messages:"id <> 'probe_m'",
          contact_details:"contact_id NOT IN (SELECT id FROM contacts WHERE source_id GLOB 'probe_c*')",
          contact_preferences:"contact_id NOT IN (SELECT id FROM contacts WHERE source_id GLOB 'probe_c*')",
          contact_preference_audit:"contact_id NOT IN (SELECT id FROM contacts WHERE source_id GLOB 'probe_c*')"}[name];
        if (['ghl_pipeline_archive','ghl_stage_archive','ghl_opportunity_archive'].includes(name))
          { if (staged) continue; throw Error('Use a clean pre-staging snapshot'); }
        h.update(JSON.stringify(name));
        for (const row of db.prepare('SELECT * FROM '+table+(filter?' WHERE '+filter:'')).iterate())
          h.update(JSON.stringify(row));
      }
      return h.digest('hex');
    }
    assert.equal(all("SELECT id FROM contacts WHERE source_id GLOB 'probe_c*'").length,0);
    assert.equal(all("SELECT id FROM conversations WHERE id='probe_t'").length,0);
    assert.equal(all("SELECT id FROM conversation_messages WHERE id='probe_m'").length,0);
    const original = fingerprint();
    function insert(rows) {
      return stageMissing(db,rows,locationId,stageMissing(db,rows,locationId));
    }
    assert.throws(()=>insert([...contacts,{...delta[0],id:'probe_duplicate'}]),/duplicate/);
    assert.equal(count('contacts'),base);
    assert.equal(fingerprint(),original);
    assert.equal(insert(contacts).added,5);
    for (const {id} of all("SELECT id FROM contacts WHERE source_id GLOB 'probe_c*'"))
      for (const channel of ['email','sms']) for (const category of ['transactional','marketing','webcare-service'])
        assert.equal(communicationAllowed(db,id,channel,category),false);
    assert.throws(()=>history([message,{...message,id:'bad',contactId:'probe_absent'}]),/unmatched/);
    assert.equal(count('conversation_messages'),messages);
    assert.equal(history([message]).added,1);
    assert.throws(()=>stage([...opportunities,{...opportunities[0],id:'bad',contactId:'probe_absent'}]),/Missing opportunity/);
    assert.equal(fingerprint(),original);
    assert.equal(stage(opportunities).added,63);
    assert.equal(fingerprint(true),original);
    if (all("SELECT name FROM sqlite_master WHERE name='contact_details'").length)
      assert.equal(all("SELECT contact_id FROM contact_details WHERE contact_id IN (SELECT id FROM contacts WHERE source_id GLOB 'probe_c*')").length,5);
    assert.equal(count('contacts'),base+5);
    assert.equal(count('conversation_messages'),messages+1);
    assert.equal(all('SELECT contact_id FROM contact_preferences WHERE global_dnd=1 AND email_dnd=1 AND sms_dnd=1 AND contact_id IN (SELECT id FROM contacts WHERE source_id GLOB \'probe_c*\')').length,5);
    const changes = ()=>db.prepare('SELECT total_changes() n').get().n;
    const before = changes();
    assert.equal(insert(contacts).added,0);
    assert.equal(history([message]).preserved,1);
    assert.equal(stage(opportunities).added,0);
    assert.equal(changes(),before);
    verify();
    assert.equal(hash(readFileSync(file)),digest);
    return {mode:'synthetic delta only',base,linked:linked.length,messages,added:5,
      staged:63,replayWrites:0,failedBatchesRolledBack:3};
  } finally {
    try { db?.close(); } finally { rmSync(dir,{recursive:true,force:true}); }
  }
}
try { console.log(JSON.stringify(probe(...process.argv.slice(2)))); }
catch (error) {
  const line = error.stack?.split('\n').find(x=>x.includes('migration-restore-probe.mjs:'))?.match(/mjs:(\d+)/)?.[1];
  console.error('Probe failed. Check private inputs and schema. Probe line',line || 'unknown');
  process.exitCode=1;
}
