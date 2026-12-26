import { assetGroups, assetControls } from './form-assets.mjs';
import { randomUUID } from 'node:crypto';
import { forms } from './form-definitions.mjs';
import { BookingError } from './calendar.mjs';
import { services } from './booking-profiles.mjs';

export const escapeHTML = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const esc = escapeHTML;
export function page(title, content) {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(title)} · Fenn Digital</title><link rel="stylesheet" href="/forms.css"></head>
    <body><main><header><b>F</b> Fenn Digital</header><h1>${esc(title)}</h1>${content}</main></body></html>`;
}

function fieldsOf(form) {
  return form.fields.map((entry, i) => {
    const [label, ...options] = Array.isArray(entry) ? entry : [entry];
    const type =
      label === 'Email *'
        ? 'email'
        : /^(Business )?phone/i.test(label)
          ? 'tel'
          : /brief|message|notes|anything else/i.test(label) || (form.fields.length > 15 && i > 0)
            ? 'textarea'
            : 'text';
    return {
      label,
      options,
      type,
      key: 'f' + i,
      required: label.endsWith('*'),
      max: type === 'textarea' ? 2000 : type === 'tel' ? 30 : 254,
    };
  });
}

const messageChoices = [
  [
    'serviceMessages',
    'I agree to receive service messages about requests, orders, appointments and my account.',
  ],
  [
    'marketingMessages',
    'I agree to receive marketing messages about offers, discounts and new products.',
  ],
];
export function renderForm(form, preview = false) {
  const slug = [...forms].find(([, v]) => v === form)?.[0];
  const fields = fieldsOf(form)
    .map(({ label, options, type, key, required, max }) => {
      const attrs = 'name="' + key + '" ' + (required ? 'required' : '');
      const input = options.length
        ? '<select ' +
          attrs +
          '><option value="">Choose…</option>' +
          options.map((o) => '<option>' + esc(o) + '</option>').join('') +
          '</select>'
        : type === 'textarea'
          ? '<textarea rows="4" ' + attrs + ' maxlength="' + max + '"></textarea>'
          : '<input type="' + type + '" ' + attrs + ' maxlength="' + max + '">';
      return '<label>' + esc(label) + input + '</label>';
    })
    .join('');
  const choices = form.messageChoices
    ? '<fieldset><legend>Optional text messages</legend>' +
      messageChoices
        .map(
          ([name, text]) =>
            '<label class="message-choice"><input type="checkbox" name="' +
            name +
            '" value="yes">' +
            esc(text) +
            '</label>',
        )
        .join('') +
      '<p>Frequency varies. Message and data rates may apply. Reply HELP for help or STOP to opt out.</p></fieldset>'
    : '';
  return page(
    form.title,
    `${preview ? '<p role="status">Private preview · ' + esc(form.hold || 'Responses are disabled here.') + '</p>' : ''}
    <p>Fields marked * are required. Please leave out passwords, payment details and patient information.</p>
    <form method="post"><fieldset ${preview ? 'disabled' : ''}>
    <input type="hidden" name="id" value="${randomUUID()}">${fields}${choices}${assetControls(slug, preview)}
    <p>Fenn Digital will use your answers to handle this request. You will not be subscribed to marketing.</p>
    <button type="submit">Submit form</button></fieldset></form>`,
  );
}

export function collectForm(db, slug, params, at = Date.now(), files = []) {
  const form = forms.get(slug);
  const reject = () => {
    throw new BookingError(400, 'Check the required fields and try again.');
  };
  const id = params.get('id');
  if (
    !form ||
    form.hold ||
    (assetGroups.has(slug) && !files.length) ||
    !/^([0-9a-f]{8})-([0-9a-f]{4})-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id || '')
  )
    reject();
  const fields = fieldsOf(form);
  const allowed = new Set(['id', ...fields.map((f) => f.key)]);
  if (form.messageChoices) for (const [key] of messageChoices) allowed.add(key);
  for (const k of params.keys()) if (!allowed.has(k) || params.getAll(k).length !== 1) reject();
  const answers = fields.map(({ key, label, type, options, required, max }) => {
    const v = (params.get(key) || '').trim();
    if (
      (required && !v) ||
      v.length > max ||
      (v && options.length && !options.includes(v)) ||
      v.includes('\0')
    )
      reject();
    if (type === 'email' && !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(v)) reject();
    if (type === 'tel' && v && (!/^\+?[\d ().-]+$/.test(v) || !/^\d{7,15}$/.test(v.replace(/\D/g, ''))))
      reject();
    return [label, v];
  });
  if (form.messageChoices)
    for (const [key, text] of messageChoices) {
      if (params.has(key) && params.get(key) !== 'yes') reject();
      answers.push([text, params.has(key) ? 'Selected · pending review' : 'Not selected']);
    }
  // An enquiry is never an instruction to send, enrol, change consent or create a contact.
  const payload = JSON.stringify([...answers, ...files]);
  const added = db
    .prepare('INSERT INTO form_responses VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING')
    .run(id, slug, at, payload).changes;
  if (
    !added &&
    !db
      .prepare('SELECT 1 FROM form_responses WHERE id=? AND form=? AND answers=?')
      .get(id, slug, payload)
  )
    throw new BookingError(409, 'This form has already been submitted.');
  return added;
}

export function nativeForms(
  db,
  { origin, enabled = '', demo = false, assets = null, limit, bookingReady = () => false },
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS form_responses(id TEXT PRIMARY KEY,form TEXT NOT NULL,created INTEGER NOT NULL,answers TEXT NOT NULL);CREATE INDEX IF NOT EXISTS form_received ON form_responses(created)',
  );
  const published = new Set(enabled.split(',').map((x) => x.trim()));
  const available = (slug, f) =>
    !f.hold &&
    (!assetGroups.has(slug) || !!assets) &&
    (demo || (published.has(slug) && (!f.booking || bookingReady(f.booking))));
  return async (req, res, url) => {
    const send = (html, code = 200) =>
      res
        .writeHead(code, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'same-origin',
        })
        .end(html);
    const path = url.pathname;
    // server.mjs authenticates every /admin/ route before calling this handler.
    if (path === '/admin/forms' && req.method === 'GET') {
      const offset = Number(url.searchParams.get('offset') || 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new BookingError(400, 'Invalid page');
      const rows = db
        .prepare('SELECT * FROM form_responses ORDER BY created DESC,id DESC LIMIT 21 OFFSET ?')
        .all(offset);
      const list = rows
        .slice(0, 20)
        .map(
          (r) =>
            '<details><summary>' +
            esc(forms.get(r.form)?.title || r.form) +
            ' · ' +
            new Date(r.created).toISOString() +
            '</summary><dl>' +
            JSON.parse(r.answers)
              .map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + esc(v || '—') + '</dd>')
              .join('') +
            '</dl></details>',
        )
        .join('');
      return send(
        page(
          'Forms and bookings',
          '<a href="/admin/landing-pages">Landing pages</a><h2>Responses</h2>' +
            (list || '<p>No responses here yet.</p>') +
            (offset ? '<a href="?offset=' + Math.max(0, offset - 20) + '">Previous</a> ' : '') +
            (rows.length > 20 ? '<a href="?offset=' + (offset + 20) + '">Next</a>' : '') +
            '<h2>Forms</h2>' +
            [...forms]
              .map(
                ([slug, f]) =>
                  '<article><a href="/admin/forms/' +
                  slug +
                  '">' +
                  esc(f.title) +
                  '</a> · ' +
                  (available(slug, f)
                    ? '<a href="/forms/' + slug + '">' + (demo ? 'Demo' : 'Public form') + '</a>'
                    : esc(f.hold || 'Private preview')) +
                  '</article>',
              )
              .join('') +
            '<h2>Appointment types</h2>' +
            [...services]
              .map(
                ([slug, [title, minutes]]) =>
                  '<article><a href="/book/' +
                  slug +
                  '">' +
                  esc(title) +
                  '</a> · ' +
                  minutes +
                  ' min</article>',
              )
              .join(''),
        ),
      );
    }
    const preview = path.startsWith('/admin/forms/');
    const issuing = !preview && path.endsWith('/uploads');
    const slug = (issuing ? path.slice(0, -8) : path).slice(preview ? 13 : 7),
      f = forms.get(slug);
    if (!f || (!preview && !available(slug, f))) throw new BookingError(404, 'Form unavailable.');
    if (issuing && (!assets || !assetGroups.has(slug) || req.method !== 'POST'))
      throw new BookingError(404, 'Unavailable.');
    if (req.method === 'GET') {
      if (!preview && assetGroups.has(slug))
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; connect-src 'self' " +
            assets.origin +
            "; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
        );
      return send(renderForm(f, preview));
    }
    if (req.method !== 'POST' || preview) throw new BookingError(405, 'Method unavailable.');
    if (req.headers.origin !== origin) throw new BookingError(403, 'Open the form on this site.');
    if (
      req.headers['content-type']?.split(';')[0] !==
      (issuing ? 'application/json' : 'application/x-www-form-urlencoded')
    )
      throw new BookingError(415, 'Unsupported format.');
    limit(req);
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 32768) throw new BookingError(413, 'Response too long.');
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString();
    if (issuing) {
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new BookingError(400, 'Invalid request.');
      }
      const result = await assets.issue(slug, data?.id, data?.files);
      return res
        .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify(result));
    }
    const params = new URLSearchParams(raw);
    let files = [];
    if (assetGroups.has(slug)) {
      if (params.getAll('ticket').length !== 1 || params.getAll('id').length !== 1)
        throw new BookingError(400, 'Files required.');
      files = await assets.verify(slug, params.get('id'), params.get('ticket'));
      params.delete('ticket');
    }
    collectForm(db, slug, params, Date.now(), files);
    if (f.booking)
      return res
        .writeHead(303, {
          Location: '/book/' + f.booking,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
        })
        .end();
    return send(page('Thank you', '<p>We have received your response.</p>'));
  };
}
