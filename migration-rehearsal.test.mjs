import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { openStore, importContacts } from './store.mjs';
import { migrateGrowth } from './growth.mjs';
import { migratePreferences } from './communication-policy.mjs';
import { rehearse } from './migration-rehearsal.mjs';

test('rehearsal combines scoped imports without changing the backup on success or late failure', t=>{
  const dir=mkdtempSync(join(tmpdir(),'fixture-'));
  t.after(()=>rmSync(dir,{recursive:true}));
  const file=join(dir,'crm.sqlite'), input=join(dir,'src.json');
  const db=openStore(dir);
  migrateGrowth(db);
  migratePreferences(db);
  const contacts=['a','b'].map(id=>({id,locationId:'test',firstName:id,tags:[]}));
  importContacts(db,contacts.slice(0,1),{expectedLocation:'test'});
  db.exec("INSERT INTO contacts VALUES('private',NULL,'Private','','','[]',NULL)");
  db.close();
  const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
  const digest=hash(file);
  const src={contacts,locationId:'test',dnd:{a:null,b:null},
    messages:[{id:'m',locationId:'test',contactId:'b',conversationId:'t',dateAdded:1000}],
    pipelines:[{id:'p',name:'P',stages:[{id:'s',name:'S'}]}],
    opportunities:[{id:'o',locationId:'test',contactId:'b',pipelineId:'p',pipelineStageId:'s',status:'won'}]};
  function run(){
    writeFileSync(input,JSON.stringify(src));
    return rehearse(file,digest,input,hash(input));
  }
  const {first,replay}=run();
  assert.equal(first.contactsAdded,1);
  assert.equal(first.independentOrUnlinked,1);
  assert.equal(first.unknown,2);
  assert.equal(first.history.added,1);
  assert.equal(first.pipeline.added,3);
  assert.equal(replay.history.preserved,1);
  assert.equal(replay.contactsAdded+replay.pipeline.added,0);
  assert.equal(hash(file),digest);
  assert.throws(()=>rehearse(file,'bad',input,hash(input)),/Checksum/);
  src.opportunities[0].contactId='absent';
  assert.throws(run,/Missing opportunity contact/);
  assert.equal(hash(file),digest);
  src.messages.push({...src.messages[0]});
  assert.throws(run,/duplicate messages/);
  assert.equal(hash(file),digest);
});
