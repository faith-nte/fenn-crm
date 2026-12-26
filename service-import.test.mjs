import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { migrateGrowth } from './growth.mjs';
import { migrateBilling } from './stripe-billing.mjs';
import { migrateBillingNotifications } from './billing-notifications.mjs';
import { migrateOutbox } from './native-outbox.mjs';
import { migrateCrmAutomation } from './crm-automation.mjs';
import { migratePreferences } from './communication-policy.mjs';
import { migrateGraphs } from './workflow-graphs.mjs';
import { migrateContacts } from './contact-management.mjs';
import { restrictionBatch, importDrafts, templateInbox } from './service-import.mjs';
import { studio } from './funnel-studio.mjs';
import { writeFileSync } from 'node:fs';
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fenn-test-')),
    db = openStore(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  migrateGrowth(db);
  migrateBilling(db);
  migrateBillingNotifications(db);
  migrateOutbox(db);
  migrateCrmAutomation(db);
  migratePreferences(db);
  migrateGraphs(db);
  migrateContacts(db);
  return { db, dir };
}
test('restriction import matches exact external IDs and addresses without generating tag workflow jobs', (t) => {
  const { db } = setup(t);
  db.exec(`INSERT INTO contacts VALUES('one','ghl1','Example','one@example.invalid','','["keep"]',NULL);
 INSERT INTO marketing_permissions VALUES('one',1,'fixture',0);
 INSERT INTO contact_preferences VALUES('one',0,0,1,0);`);
  const row = { sourceId: 'ghl1', email: 'one@example.invalid', tags: ['email stop'], emailDnd: true };
  const count = () => db.prepare('select count(*) n from native_outbox').get().n,
    before = count();
  assert.throws(() =>
    restrictionBatch(db, [row, { ...row, sourceId: 'bad', email: 'bad@example.invalid' }]),
  );
  assert.equal(db.prepare('select permitted from marketing_permissions').get().permitted, 1);
  assert.deepEqual(restrictionBatch(db, [row]), { checked: 1, tagged: 1, blocked: 1 });
  assert.deepEqual(restrictionBatch(db, [row]), { checked: 1, tagged: 0, blocked: 0 });
  assert.equal(db.prepare('select permitted from marketing_permissions').get().permitted, 0);
  assert.equal(db.prepare('select email_dnd+sms_dnd n from contact_preferences').get().n, 2);
  assert.deepEqual(JSON.parse(db.prepare('select tags from contacts').get().tags), [
    'keep',
    'email stop',
  ]);
  assert.equal(db.prepare('select count(*) n from contact_tag_links').get().n, 2);
  assert.equal(count(), before);
  db.exec(`UPDATE contacts SET tags='["keep","email stop","new"]'`);
  assert.ok(count() > before);
});
test('only reviewed templates and source-published workflow drafts enter the library', (t) => {
  const { db } = setup(t);
  const rows = [
    { kind: 'campaign' },
    { kind: 'workflow', status: 'Draft' },
    { kind: 'workflow', status: 'Published', name: 'Missing rules' },
    {
      kind: 'workflow',
      name: 'Reviewed',
      sourceId: 'w',
      status: 'Published',
      reviewed: true,
      definition: { trigger: 'contact.created', actions: [{ type: 'wait', minutes: 30 }] },
    },
    {
      kind: 'template',
      name: 'Example',
      reviewed: true,
      sourceId: 'e',
      subject: 'Hello',
      body: 'Welcome {{name}}',
    },
  ];
  assert.deepEqual(importDrafts(db, rows), { created: 2, existing: 0, excluded: 2, review: 1 });
  assert.equal(importDrafts(db, rows).existing, 2);
  assert.equal(db.prepare('SELECT count(*) n from workflow_versions').get().n, 0);
});
test('funnel drafts survive reopening, protect opt-outs, reject stale writes and allow linked steps', (t) => {
  const { db, dir } = setup(t);
  writeFileSync(
    join(dir, 'routes.json'),
    JSON.stringify({
      publicRoutes: { 'bye.fenn.digital': { '/': 1 }, 'leadgen.fenn.digital': { '/schedule': 1 } },
    }),
  );
  const s = studio(db, dir),
    data = s.list(),
    bye = data.pages.find((p) => p.host.startsWith('bye'));
  assert.throws(() => s.save({ ...bye, blocks: [{ kind: 'text', text: 'Something' }] }));
  const p = {
    title: 'New',
    host: 'meet.fenn.digital',
    path: '/new',
    revision: 0,
    blocks: [{ kind: 'button', text: 'Book', target: '/next/leadgen.fenn.digital/schedule' }],
  };
  assert.throws(() => s.save({ ...p, blocks: [{ ...p.blocks[0], target: 'javascript:bad' }] }));
  s.save(p);
  assert.throws(() => s.save(p));
  const saved = studio(db, dir)
    .list()
    .pages.find((page) => page.path === '/new');
  assert.equal(saved.revision, 1);
  s.save({ ...saved, title: 'Changed' });
  assert.throws(() => s.save(saved));
  assert.equal(s.list().pages.length, 3);
});
test('review inbox isolates source copy and rejects conflicting replacements or campaigns atomically', (t) => {
  const { db } = setup(t);
  const before = db.prepare('SELECT count(*) n FROM marketing_templates').get().n;
  const row = { kind: 'template', folder: 'Root', name: 'Welcome', body: 'Hello {{contact.name}}' };
  const bundle = { format: 'fenn.template-review.v1', templates: [row] };
  assert.equal(templateInbox(db, bundle).length, 1);
  assert.equal(templateInbox(db, bundle).length, 1);
  for (const change of [{ kind: 'campaign' }, { body: 'Changed' }]) {
    assert.throws(() =>
      templateInbox(db, {
        ...bundle,
        templates: [
          { ...row, name: 'Other' },
          { ...row, ...change },
        ],
      }),
    );
  }
  assert.equal(templateInbox(db).length, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM marketing_templates').get().n, before);
});
import { workflowReview } from './published-workflows.mjs';
test('workflow review excludes the six inactive entries and never enrols a contact', (t) => {
  const { db } = setup(t),
    rows = workflowReview(db);
  assert.equal(rows.length, 56);
  assert.equal(rows.filter((r) => r.enrolled).length, 1);
  assert.equal(rows.filter((r) => r.handler).length, 5);
  assert.equal(db.prepare('SELECT count(*) n FROM workflow_graphs').get().n, 0);
});
import { communicationAllowed } from './communication-policy.mjs';
test('existing stop tags restrict marketing across duplicate addresses without changing service preferences', (t) => {
  const { db } = setup(t);
  db.exec(`INSERT INTO contacts VALUES('one','ghl1','Example','one@example.invalid','','[]',NULL);
 INSERT INTO contacts VALUES('two','ghl2','Other','ONE@example.invalid','','[]',NULL);
 INSERT INTO marketing_permissions VALUES('one',1,'fixture',0)`);
  assert.equal(communicationAllowed(db, 'one', 'email', 'marketing'), true);
  for (const tag of ['email stop', 'DND', 'Unsubscribe', 'unsubscribed']) {
    db.prepare("UPDATE contacts SET tags=? WHERE id='two'").run(JSON.stringify([tag]));
    assert.equal(communicationAllowed(db, 'one', 'email', 'marketing'), false);
    assert.equal(communicationAllowed(db, 'one', 'email', 'transactional'), true);
  }
});
