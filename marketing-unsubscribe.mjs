import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { atomic } from './store.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
export function migrateUnsubscribe(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS marketing_links(token_hash TEXT PRIMARY KEY,address_hash TEXT NOT NULL,issued INTEGER NOT NULL,used INTEGER)',
  );
}
export function marketingLink(db, env, email) {
  const origin = env.CRM_URL;
  if (
    env.CRM_UNSUBSCRIBE_VERIFIED !== '1' ||
    !origin ||
    new URL(origin).protocol !== 'https:' ||
    new URL(origin).origin !== origin
  )
    throw Error('Verify the public unsubscribe route before marketing delivery.');
  const token = randomBytes(32).toString('hex');
  db.prepare('INSERT INTO marketing_links VALUES(?,?,?,NULL)').run(
    hash(token),
    hash(email.trim().toLowerCase()),
    Date.now(),
  );
  return origin + '/unsubscribe?t=' + token;
}
function suppress(db, addressHash, now) {
  db.prepare('INSERT OR IGNORE INTO marketing_email_suppressions VALUES(?,?)').run(addressHash, now);
  const update = db.prepare(
    "UPDATE marketing_permissions SET permitted=0,recorded_at=?,evidence='Email unsubscribe' WHERE contact_id=? AND permitted=1",
  );
  for (const c of db.prepare('SELECT id,email FROM contacts WHERE email IS NOT NULL').iterate()) {
    if (hash(c.email.trim().toLowerCase()) === addressHash) update.run(now, c.id);
  }
}

function withdraw(db, token) {
  return atomic(db, () => {
    const key = hash(token),
      link = db.prepare('SELECT * FROM marketing_links WHERE token_hash=?').get(key);
    if (!link) return false;
    if (link.used !== null) return true;
    const now = Date.now();
    suppress(db, link.address_hash, now);
    db.prepare('UPDATE marketing_links SET used=? WHERE token_hash=?').run(now, key);
    return true;
  });
}

const fallback = `<p>Enter the address that received the email. This stops marketing from Fenn Digital. Existing restrictions stay in place.</p>
<form method="post" action="/unsubscribe">
<label>Email address<input required type="email" name="address" autocomplete="email" maxlength="254"></label>
<button type="submit">Unsubscribe from marketing emails</button></form>
<p>For help with other email preferences, contact info@fenn.digital.</p>`;

export async function unsubscribe(db, url, req, res, limit = () => {}) {
  const tokens = url.searchParams.getAll('t');
  const token = tokens[0],
    manual = tokens.length === 0;
  function page(status, content) {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': manual ? 'same-origin' : 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    res.end(
      '<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/forms.css"><title>Fenn Digital email preferences</title><main><header>Fenn Digital</header><h1>Email preferences</h1>' +
        content +
        '</main></html>',
    );
  }
  const invalid =
    '<p>This link could not be verified.</p><a href="/unsubscribe">Unsubscribe by email address</a>';
  if (
    !manual &&
    (tokens.length !== 1 ||
      !/^[0-9a-f]{64}$/.test(token) ||
      !db.prepare('SELECT 1 FROM marketing_links WHERE token_hash=?').get(hash(token)))
  )
    return page(400, invalid);
  if (req.method === 'GET' || req.method === 'HEAD')
    return page(
      200,
      manual
        ? fallback
        : '<form method="post"><button name="List-Unsubscribe" value="One-Click">Unsubscribe from marketing emails</button></form>',
    );
  if (req.method !== 'POST') return page(405, 'Unsupported request.');
  if (manual) {
    if (req.headers.origin !== url.origin || url.search)
      return page(403, '<a href="/unsubscribe">Open email preferences</a>');
    limit(req);
  }
  const type = (req.headers['content-type'] || '').split(';')[0].trim();
  if (!['application/x-www-form-urlencoded', 'multipart/form-data'].includes(type))
    return page(415, 'Unsupported form.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) return page(413, 'Form too large.');
    chunks.push(chunk);
  }
  let form;
  try {
    form = await new Response(Buffer.concat(chunks), {
      headers: { 'Content-Type': req.headers['content-type'] },
    }).formData();
  } catch {
    return page(400, 'Invalid form.');
  }
  if ([...form.keys()].length !== 1) return page(400, 'Invalid request.');
  if (manual) {
    const raw = form.get('address');
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))
      return page(400, '<p>Check the email address and try again.</p>' + fallback);
    atomic(db, () => suppress(db, hash(email), Date.now()));
  } else if (form.get('List-Unsubscribe') !== 'One-Click' || !withdraw(db, token))
    return page(400, invalid);
  return page(200, '<p>You have unsubscribed from marketing emails.</p>');
}

// Trusted provider feedback only. Never let an anonymous form disable
// transactional delivery. Do not persist raw addresses or provider payloads.
export function applyFeedback(db, input, now = Date.now()) {
  const events = Array.isArray(input) ? input : [input];
  if (!events.length || events.length > 500) return false;
  const rows = [];
  for (const event of events) {
    const email = typeof event?.email === 'string' ? event.email.trim().toLowerCase() : '';
    if (
      !['spam', 'hard_bounce', 'unsubscribed', 'soft_bounce'].includes(event?.event) ||
      !email ||
      email.length > 254 ||
      !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email) ||
      typeof event['message-id'] !== 'string' ||
      !event['message-id'].trim() ||
      event['message-id'].length > 998
    )
      return false;
    if (event.event === 'soft_bounce') continue;
    const address = hash(email);
    rows.push([
      hash(JSON.stringify([event.event, address, event['message-id']])),
      address,
      event.event,
      now,
    ]);
  }
  return atomic(db, () => {
    const insert = db.prepare(
      'INSERT OR IGNORE INTO email_feedback(event_key,address_hash,reason,received) VALUES(?,?,?,?)',
    );
    for (const row of rows) if (insert.run(...row).changes) suppress(db, row[1], now);
    return true;
  });
}

export function feedbackAuthorised(header, secret) {
  if (
    typeof secret !== 'string' ||
    secret.length < 32 ||
    /\s/.test(secret) ||
    typeof header !== 'string'
  )
    return false;
  return timingSafeEqual(Buffer.from(hash(header), 'hex'), Buffer.from(hash('Bearer ' + secret), 'hex'));
}
