import { atomic } from './store.mjs';
import { createHash } from 'node:crypto';
import { saveGraph } from './workflow-graphs.mjs';
import { saveTemplate } from './marketing-automation.mjs';
const digest = (x) => createHash('sha256').update(x).digest('hex');
const invalid = () => {
  throw Error('Conflicting or unverified source evidence. No restriction batch committed.');
};
// Run on a detached copy. Never match on a name or treat a tag as new consent.
export function restrictionBatch(db, records) {
  return atomic(db, () => {
    const seen = new Set(),
      addresses = new Set();
    const outbox = () => db.prepare('SELECT count(*) AS n FROM native_outbox').get().n;
    const before = outbox();
    let tagged = 0,
      blocked = 0;
    db.exec(`CREATE TEMP TRIGGER intake_quiet_tags BEFORE INSERT ON main.native_outbox
     WHEN NEW.source='contacts' AND NEW.type IN ('contact.tags_changed','contact.tag_added','contact.updated')
     BEGIN SELECT RAISE(IGNORE); END;`);
    for (const row of records) {
      const { sourceId, tags } = row,
        email = String(row.email || '')
          .trim()
          .toLowerCase();
      if (
        !sourceId ||
        seen.has(sourceId) ||
        addresses.has(email) ||
        !/^\S+@\S+\.\S+$/.test(email) ||
        !Array.isArray(tags) ||
        tags.some((t) => !['email stop', 'dnd', 'unsubscribe', 'unsubscribed'].includes(t))
      )
        invalid();
      seen.add(sourceId);
      addresses.add(email);
      const matches = db
        .prepare('SELECT * FROM contacts WHERE source_id=? OR lower(trim(email))=?')
        .all(sourceId, email);
      if (
        matches.length !== 1 ||
        matches[0].source_id !== sourceId ||
        matches[0].email.trim().toLowerCase() !== email
      )
        invalid();
      const c = matches[0],
        now = Date.now(),
        current = JSON.parse(c.tags);
      if (!Array.isArray(current)) invalid();
      const next = [...current];
      for (const tag of tags) if (!next.some((t) => t.trim().toLowerCase() === tag)) next.push(tag);
      if (next.length !== current.length) {
        db.prepare('UPDATE contacts SET tags=? WHERE id=?').run(JSON.stringify(next), c.id);
        db.prepare('INSERT INTO contact_profile_audit(contact_id,operation,at) VALUES(?,?,?)').run(
          c.id,
          'GHL restriction tags',
          now,
        );
        tagged++;
      }
      if (tags.length || row.emailDnd === true || row.globalDnd === true) {
        blocked += db
          .prepare('INSERT OR IGNORE INTO marketing_email_suppressions VALUES(?,?)')
          .run(digest(email), now).changes;
        db.prepare(
          "UPDATE marketing_permissions SET permitted=0,evidence='GHL restriction',recorded_at=? WHERE contact_id=? AND permitted=1",
        ).run(now, c.id);
      }
      if (row.emailDnd === true || row.globalDnd === true) {
        db.prepare(
          `INSERT INTO contact_preferences(contact_id,global_dnd,email_dnd,sms_dnd,updated_at) VALUES(?,?,?,0,?)
      ON CONFLICT(contact_id) DO UPDATE SET global_dnd=max(global_dnd,excluded.global_dnd),email_dnd=max(email_dnd,excluded.email_dnd),updated_at=excluded.updated_at
      WHERE global_dnd<excluded.global_dnd OR email_dnd<excluded.email_dnd`,
        ).run(c.id, Number(row.globalDnd === true), Number(row.emailDnd === true), now);
      }
    }
    db.exec('DROP TRIGGER temp.intake_quiet_tags');
    if (outbox() !== before) invalid();
    return { checked: seen.size, tagged, blocked };
  });
}
// Only verified native definitions. A GHL title or preview alone is insufficient.
export function importDrafts(db, rows) {
  const report = { created: 0, existing: 0, excluded: 0, review: 0 };
  for (const r of rows) {
    if (
      !['workflow', 'template'].includes(r.kind) ||
      (r.kind === 'workflow' && r.status !== 'Published')
    ) {
      report.excluded++;
      continue;
    }
    if (
      r.reviewed !== true ||
      typeof r.sourceId !== 'string' ||
      !r.sourceId.trim() ||
      typeof r.name !== 'string' ||
      !r.name.trim()
    ) {
      report.review++;
      continue;
    }
    const name = r.name.trim(),
      table = r.kind === 'workflow' ? 'workflow_graphs' : 'marketing_templates';
    const matches = db.prepare('SELECT id FROM ' + table + ' WHERE name=? COLLATE NOCASE').all(name);
    if (matches.length) {
      report.existing++;
      continue;
    }
    if (r.kind === 'workflow') {
      if (!r.definition?.actions?.length) {
        report.review++;
        continue;
      }
      saveGraph(db, { name, definition: r.definition, description: 'GHL import for review' });
    } else {
      if (!r.subject || !r.body) {
        report.review++;
        continue;
      }
      saveTemplate(db, { name, subject: r.subject, body: r.body, kind: 'marketing' });
    }
    report.created++;
  }
  return report;
}

// Keep provider copy outside sendable templates until merge fields, links and subjects are reviewed.
export function templateInbox(db, bundle) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS ghl_template_review(folder TEXT NOT NULL,name TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(folder,name))',
  );
  if (bundle !== undefined)
    atomic(db, () => {
      if (
        bundle?.format !== 'fenn.template-review.v1' ||
        !Array.isArray(bundle.templates) ||
        !bundle.templates.length ||
        bundle.templates.length > 100
      )
        throw Error('Choose a Fenn template review file.');
      for (const row of bundle.templates) {
        if (
          row?.kind !== 'template' ||
          !['name', 'folder', 'body'].every(
            (k) =>
              typeof row[k] === 'string' &&
              row[k].trim() &&
              !row[k].includes('\0') &&
              row[k].length <= (k === 'body' ? 80000 : 160),
          )
        )
          throw Error('Invalid template entry.');
        const { name, folder, body } = row;
        const prior = db
          .prepare('SELECT body FROM ghl_template_review WHERE folder=? AND name=?')
          .get(folder, name);
        if (prior && prior.body !== body) throw Error('Source copy changed. Review before replacing.');
        if (!prior) db.prepare('INSERT INTO ghl_template_review VALUES(?,?,?)').run(folder, name, body);
      }
    });
  return db.prepare('SELECT folder,name,body FROM ghl_template_review ORDER BY folder,name').all();
}
