import { randomUUID, createHash } from 'node:crypto';
import { atomic, setting } from './store.mjs';
import { setPreferences, communicationAllowed } from './communication-policy.mjs';

const clean = v => String(v ?? '').trim();
const lower = v => clean(v).toLowerCase();
function phone(value) {
  const digits = clean(value).replace(/\D/g, '').replace(/^00/, '');
  return digits.replace(/^0/, '44');
}
const check = (ok, message) => { if (!ok) throw Error(message); };

// Only inside the caller's write transaction. Shadow the two expected historical
// events on this connection. Unexpected outbox writes abort the whole batch.
// Never alter persistent triggers, existing events or other connections.
export function historicalWrites(db, action) {
  if (!db.isTransaction) throw Error('Migration transaction required');
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_outbox'").get())
    return action();
  const count = () => db.prepare('SELECT count(*) n FROM native_outbox').get().n;
  const before = count();
  db.exec(`CREATE TEMP TRIGGER migration_history_only BEFORE INSERT ON main.native_outbox
    WHEN NEW.source='contacts' AND NEW.type IN ('contact.created','contact.dnd_changed')
      AND EXISTS(SELECT 1 FROM contacts WHERE id=NEW.record_id AND source_id IS NOT NULL)
    BEGIN SELECT RAISE(IGNORE); END;`);
  try {
    const result = action();
    check(count() === before, 'Unexpected outbox write');
    return result;
  } finally { db.exec('DROP TRIGGER temp.migration_history_only'); }
}

// Full location snapshot. Never modify existing contacts or emit business events.
// Review missing IDs privately before supplying the exact allowlist for commit.
export function stageMissing(db, rows, location, approved = null) {
  return atomic(db, () => {
    check(location && setting(db, 'highLevelLocation') === location, 'Location mismatch');
    check(Array.isArray(rows) && rows.length, 'Full snapshot required');
    const ids = new Set();
    for (const r of rows) {
      check(typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(r.id) &&
        !ids.has(r.id) && r.locationId === location, 'Invalid source identity');
      ids.add(r.id);
    }
    const current = db.prepare('SELECT id,source_id,name,email,phone FROM contacts').all();
    const linked = new Set(current.map(c => c.source_id).filter(Boolean));
    check([...linked].every(id => ids.has(id)), 'Existing ID missing from snapshot');
    const missing = rows.filter(r => !linked.has(r.id));
    const digest = createHash('sha256').update(JSON.stringify([current.sort((a,b) =>
      a.id.localeCompare(b.id)), rows])).digest('hex');
    const plan = { digest, missing: missing.map(r => r.id), added: 0 };
    if (!approved || !missing.length) return plan;
    check(approved.digest === digest && Array.isArray(approved.missing) &&
      approved.missing.length === missing.length &&
      plan.missing.every(id => approved.missing.includes(id)), 'Rehearse this snapshot first');
    const emails = new Set(current.map(c => lower(c.email)).filter(Boolean));
    const phones = new Set(current.map(c => phone(c.phone)).filter(Boolean));
    const names = new Set(current.map(c => lower(c.name)).filter(Boolean));
    return historicalWrites(db, () => {
      for (const r of missing) {
        const email = lower(r.email), number = phone(r.phone);
        const name = clean(r.contactName) || [clean(r.firstName), clean(r.lastName)].filter(Boolean).join(' ');
        check(name || email || number, 'Empty identity');
        check(!clean(r.phone) || (/^\+?[\d ().-]+$/.test(clean(r.phone)) &&
          /^[1-9]\d{6,14}$/.test(number)), 'Review phone');
        check(!emails.has(email) && !phones.has(number) && !names.has(lower(name)), 'Review possible duplicate');
        if (email) emails.add(email);
        if (number) phones.add(number);
        if (name) names.add(lower(name));
        check(Array.isArray(r.tags) && r.tags.every(t => typeof t === 'string'), 'Missing tags');
        const id = randomUUID();
        db.prepare('INSERT INTO contacts(id,source_id,name,email,phone,tags,archive) VALUES(?,?,?,?,?,?,?)')
          .run(id, r.id, name || email || clean(r.phone), email, clean(r.phone), JSON.stringify(r.tags), JSON.stringify(r));
        setPreferences(db, id, {global:true, email:true, sms:true}, 'migration-hold');
        for (const channel of ['email','sms']) for (const category of ['transactional','marketing','webcare-service'])
          check(!communicationAllowed(db,id,channel,category), 'Unrestricted import');
        plan.added++;
      }
      check(!db.prepare('PRAGMA foreign_key_check').get() &&
        db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'Integrity check failed');
      return plan;
    });
  });
}
