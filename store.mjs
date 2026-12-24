import { DatabaseSync } from 'node:sqlite';
import { initNotifications } from './notifications.mjs';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const home = fileURLToPath(new URL('.', import.meta.url));
export const archive = process.env.CRM_HIGHLEVEL_ARCHIVE ? resolve(process.env.CRM_HIGHLEVEL_ARCHIVE) : resolve(home, '../Goal 11, archive');
export const defaultDataDir = process.env.CRM_DATA_DIR ? resolve(process.env.CRM_DATA_DIR) : resolve(home, '.data');
export const slug = 'freedom-15-website';

export function openStore(directory = defaultDataDir) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolve(directory, 'crm.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY, source_id TEXT UNIQUE, name TEXT NOT NULL,
      email TEXT NOT NULL, phone TEXT NOT NULL, tags TEXT NOT NULL, archive TEXT
    );
    CREATE INDEX IF NOT EXISTS contacts_email ON contacts(email);
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id)
    );
    CREATE INDEX IF NOT EXISTS conversations_contact ON conversations(contact_id);
    CREATE TABLE IF NOT EXISTS payment_subscriptions (
      id TEXT PRIMARY KEY, contact_id TEXT REFERENCES contacts(id), customer TEXT NOT NULL,
      provider TEXT NOT NULL, provider_id TEXT NOT NULL, status TEXT NOT NULL, product TEXT NOT NULL,
      currency TEXT NOT NULL, amount_minor INTEGER NOT NULL, interval TEXT NOT NULL, interval_count INTEGER NOT NULL,
      period_end TEXT, ends_at_period INTEGER NOT NULL, active_snapshot INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
      sent_at INTEGER NOT NULL, channel TEXT NOT NULL, direction TEXT NOT NULL,
      status TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, content_type TEXT NOT NULL,
      attachments TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversation_messages_time ON conversation_messages(conversation_id, sent_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS conversation_email_links (
      message_id TEXT PRIMARY KEY REFERENCES conversation_messages(id), internet_id TEXT NOT NULL,
      mailbox TEXT, gmail_id TEXT, gmail_thread TEXT,
      UNIQUE(mailbox, gmail_id)
    );
    CREATE INDEX IF NOT EXISTS conversation_email_internet_id ON conversation_email_links(internet_id);
    CREATE TABLE IF NOT EXISTS gmail_conversations (
      mailbox TEXT NOT NULL, gmail_thread TEXT NOT NULL, conversation_id TEXT NOT NULL REFERENCES conversations(id),
      PRIMARY KEY(mailbox, gmail_thread)
    );
    CREATE INDEX IF NOT EXISTS gmail_conversations_crm ON gmail_conversations(mailbox, conversation_id);
    CREATE TABLE IF NOT EXISTS gmail_delivery (
      request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, conversation_id TEXT NOT NULL, internet_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('sending', 'sent'))
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY, contact_id TEXT REFERENCES contacts(id), name TEXT NOT NULL,
      email TEXT NOT NULL, notes TEXT NOT NULL, starts INTEGER NOT NULL, ends INTEGER NOT NULL,
      blocked_from INTEGER NOT NULL, blocked_until INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','confirmed','released')),
      calendar TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bookings_time ON bookings(blocked_from, blocked_until);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_requests (state TEXT PRIMARY KEY, verifier TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  initNotifications(db);
  return db;
}

export function atomic(db, action) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function setting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function saveSetting(db, key, value) {
  db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
}

export const defaultSchedule = {
  title: '30-minute website consultation',
  timezone: 'Europe/London',
  duration: 30,
  interval: 30,
  before: 15,
  after: 15,
  notice: 60,
  horizon: 60,
  start: '09:00',
  end: '17:00',
  days: [1, 2, 3, 4, 5],
  enabled: false,
};

export function importContacts(db, source, { includeHistory = false, expectedLocation = process.env.CRM_HIGHLEVEL_LOCATION_ID } = {}) {
  const list = Array.isArray(source) ? source : source?.contacts;
  if (!Array.isArray(list) || list.length > 10000) throw new Error('Choose a HighLevel contacts JSON export with up to 10,000 records.');
  const records = list.map((row) => {
    if (!row || typeof row !== 'object' || typeof (row.id ?? row._id) !== 'string') {
      throw new Error('Every imported contact needs a HighLevel ID.');
    }
    const sourceId = row.id ?? row._id;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sourceId)) throw new Error('An imported contact has an invalid ID.');
    const location = row.locationId ?? '';
    if (typeof location !== 'string' || (location && !/^[A-Za-z0-9_-]{1,128}$/.test(location))) {
      throw new Error('An imported contact has an invalid HighLevel location ID.');
    }
    const clean = (value) => String(value ?? '').trim();
    const name = clean(row.contactName) || [clean(row.firstName), clean(row.lastName)].filter(Boolean).join(' ')
      || clean(row.email) || 'Unnamed contact';
    const tags = Array.isArray(row.tags) ? row.tags.filter((tag) => typeof tag === 'string') : [];
    const extra = includeHistory ? {
      notes: archivedFile(`crm/contact-notes-${sourceId}.json`)?.notes ?? [],
      tasks: archivedFile(`crm/contact-tasks-${sourceId}.json`)?.tasks ?? [],
    } : {};
    return { sourceId, location, name, email: clean(row.email).toLowerCase(), phone: clean(row.phone), tags, original: { ...row, ...extra } };
  });
  const ids = new Set(records.map((r) => r.sourceId));
  if (ids.size !== records.length) throw new Error('The import has duplicate HighLevel contact IDs.');

  return atomic(db, () => {
    const previousLocation = setting(db, 'highLevelLocation');
    const locations = new Set(records.map((record) => record.location).filter(Boolean));
    if (previousLocation) locations.add(previousLocation);
    if (expectedLocation) locations.add(expectedLocation);
    if (locations.size > 1) throw new Error('This export contains a contact from a different HighLevel location.');
    if (locations.size && !previousLocation) saveSetting(db, 'highLevelLocation', locations.values().next().value);
    const byId = db.prepare('SELECT id, archive FROM contacts WHERE source_id = ?');
    const byEmail = db.prepare("SELECT id FROM contacts WHERE email = ? AND email <> '' AND source_id IS NULL LIMIT 2");
    const insert = db.prepare('INSERT INTO contacts VALUES (?,?,?,?,?,?,?)');
    const update = db.prepare('UPDATE contacts SET source_id=?,name=?,email=?,phone=?,tags=?,archive=? WHERE id=?');
    let added = 0;
    for (const r of records) {
      const prior = byId.get(r.sourceId);
      const candidates = prior ? [] : byEmail.all(r.email);
      const id = prior?.id ?? (candidates.length === 1 ? candidates[0].id : null);
      const original = { ...(prior?.archive ? JSON.parse(prior.archive) : {}), ...r.original };
      // Once the owner has managed a contact in CRM, a repeat legacy import
      // must not silently overwrite its identity, tags or billing mapping.
      const managed = id && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='contact_details'").get();
      let identity = [r.name,r.email,r.phone], tags = r.tags;
      if(managed){
        const existing=db.prepare('SELECT name,email,phone,tags FROM contacts WHERE id=?').get(id);
        const details=db.prepare('SELECT first_name,last_name,archived_at FROM contact_details WHERE contact_id=?').get(id);
        const edited=details?.first_name!=null||details?.last_name!=null||details?.archived_at!=null;
        const hasTable=name=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
        const pinned=(hasTable('stripe_billing_customers')&&db.prepare('SELECT 1 FROM stripe_billing_customers WHERE contact_id=?').get(id))||
          (hasTable('stripe_billing_records')&&db.prepare('SELECT 1 FROM stripe_billing_records WHERE contact_id=?').get(id))||
          db.prepare("SELECT 1 FROM payment_subscriptions WHERE provider='stripe' AND contact_id=?").get(id);
        if(edited)identity=[existing.name,existing.email,existing.phone];
        else if(pinned)identity[1]=existing.email;
        // CRM tags take precedence over an old export after management.
        if(db.prepare("SELECT 1 FROM contact_profile_audit WHERE contact_id=? AND operation IN ('tag_assign','tag_remove')").get(id)) tags=JSON.parse(existing.tags);
      }
      const values = [r.sourceId, ...identity, JSON.stringify(tags), JSON.stringify(original)];
      if (id) update.run(...values, id);
      else {
        insert.run(randomUUID(), ...values);
        added++;
      }
    }
    return { total: records.length, added, updated: records.length - added };
  });
}

function archivedFile(filename) {
  try { return JSON.parse(readFileSync(resolve(archive, filename), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function importArchive(db) {
  const expectedLocation = process.env.CRM_HIGHLEVEL_LOCATION_ID ?? archivedFile('account/location.json')?.location?.id;
  return importContacts(db, archivedFile('crm/contacts.json'), { includeHistory: true, expectedLocation });
}
