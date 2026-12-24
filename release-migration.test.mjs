import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { smtpService } from './smtp.mjs';

async function migrate(directory, root, current) {
  const load = name => import(new URL(name + '.mjs', root));
  const db = (await load('store')).openStore(directory);
  try {
    for (const [module, method] of [
      ['growth','migrateGrowth'], ['stripe-billing','migrateBilling'],
      ['subscription-editor','migrateSubscriptionEditor'], ['billing-notifications','migrateBillingNotifications'],
      ['native-outbox','migrateOutbox'], ['crm-automation','migrateCrmAutomation'],
      ['marketing-campaigns','migrateCampaigns'], ['communication-policy','migratePreferences'],
      ['workflow-graphs','migrateGraphs'], ['contact-management','migrateContacts']
    ]) {
      if (current && method === 'migrateBillingNotifications') smtpService(db, {demo:true, env:{}});
      (await load(module))[method](db);
    }
    return db;
  } catch (error) { db.close(); throw error; }
}

test('release migration preserves synthetic records across two restarts', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'fenn-release-'));
  let db;
  t.after(() => { if (db?.isOpen) db.close(); rmSync(directory, {recursive:true}); });
  const baseline = process.env.FENN_TEST_BASELINE;
  db = await migrate(directory, baseline ? pathToFileURL(join(baseline, '/')) : import.meta.url, false);
  db.exec(`INSERT INTO contacts(id,name,email,phone,tags) VALUES('fixture','Test','fixture@example.invalid','','["demo"]');
    INSERT INTO stripe_billing_customers VALUES('test','acct_demo','fixture','cus_demo');
    INSERT INTO settings VALUES('fixture','"preserve"');
    UPDATE marketing_templates SET name='Custom fixture' WHERE id=(SELECT min(id) FROM marketing_templates);`);
  const tables = ['contacts','stripe_billing_customers','settings','marketing_templates','marketing_template_versions','native_workflows','automation_definitions'];
  const snapshot = () => tables.map(table => db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  const expected = snapshot();
  for (const rows of expected) assert.ok(rows.length);
  for (let i=0; i<2; i++) {
    db.close();
    db = await migrate(directory, import.meta.url, true);
    assert.deepEqual(snapshot(), expected);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM smtp_delivery').get().n,0);
  }
});
