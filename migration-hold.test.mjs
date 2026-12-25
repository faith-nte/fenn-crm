import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore, importContacts } from './store.mjs';
import { migrateGrowth } from './growth.mjs';
import { migratePreferences } from './communication-policy.mjs';
import { stageMissing } from './migration-hold.mjs';

test('location, replay, stale plan, duplicate rollback and holds', t => {
  const dir = mkdtempSync(join(tmpdir(),'hold-'));
  const db = openStore(dir);
  t.after(() => { db.close(); rmSync(dir,{recursive:true}); });
  migrateGrowth(db);
  migratePreferences(db);
  const row = id => ({id,locationId:'test',firstName:id,tags:[],email:id+'@example.org'});
  const rows = [row('a'),row('b'),row('c')];
  rows[0].phone = '+441234567890';
  importContacts(db,[rows[0]],{expectedLocation:'test'});
  const before = db.prepare('SELECT * FROM contacts').get();
  const stage = plan => stageMissing(db,rows,'test',plan);
  const plan = stage();
  assert.deepEqual(plan.missing,['b','c']);
  assert.throws(() => stageMissing(db,rows,'other'));
  assert.throws(() => stageMissing(db,rows.slice(1),'test'));
  for (const change of [{phone:'01234 567890'},{email:' B@example.org '},{phone:'LCVerify'}]) {
    rows[2] = {...row('c'),...change};
    assert.throws(() => stage(plan),/Rehearse/);
    assert.throws(() => stage(stage()),/Review/);
    assert.equal(db.prepare('SELECT count(*) n FROM contacts').get().n,1);
  }
  rows[2] = row('c');
  assert.equal(stage(plan).added,2);
  assert.equal(stage(plan).added,0);
  assert.deepEqual(db.prepare("SELECT * FROM contacts WHERE source_id='a'").get(),before);
  assert.equal(db.prepare('SELECT count(*) n FROM contact_preferences WHERE global_dnd AND email_dnd AND sms_dnd').get().n,2);
});
