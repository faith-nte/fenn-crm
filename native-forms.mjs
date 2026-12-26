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

export function renderForm(form, preview = false) {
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
  return page(
    form.title,
    `${preview ? '<p role="status">Private preview · ' + esc(form.hold || 'Responses are disabled here.') + '</p>' : ''}
    <p>Fields marked * are required. Please leave out passwords, payment details and patient information.</p>
    <form method="post"><fieldset ${preview ? 'disabled' : ''}>
    <input type="hidden" name="id" value="${randomUUID()}">${fields}
    <p>Fenn Digital will use your answers to handle this request. You will not be subscribed to marketing.</p>
    <button type="submit">Submit form</button></fieldset></form>`,
  );
}

export function collectForm(db, slug, params, at = Date.now()) {
  const form = forms.get(slug);
  const reject = () => {
    throw new BookingError(400, 'Check the required fields and try again.');
  };
  const id = params.get('id');
  if (
    !form ||
    form.hold ||
    !/^([0-9a-f]{8})-([0-9a-f]{4})-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id || '')
  )
    reject();
  const fields = fieldsOf(form);
  const allowed = new Set(['id', ...fields.map((f) => f.key)]);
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
  // An enquiry is never an instruction to send, enrol, change consent or create a contact.
  const payload = JSON.stringify(answers);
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

export function nativeForms(db, { origin, enabled = '', demo = false, limit }) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS form_responses(id TEXT PRIMARY KEY,form TEXT NOT NULL,created INTEGER NOT NULL,answers TEXT NOT NULL);CREATE INDEX IF NOT EXISTS form_received ON form_responses(created)',
  );
  const published = new Set(enabled.split(',').map((x) => x.trim()));
  const available = (slug, f) => !f.hold && (demo || published.has(slug));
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
    const slug = path.slice(preview ? 13 : 7),
      f = forms.get(slug);
    if (!f || (!preview && !available(slug, f))) throw new BookingError(404, 'Form unavailable.');
    if (req.method === 'GET') return send(renderForm(f, preview));
    if (req.method !== 'POST' || preview) throw new BookingError(405, 'Method unavailable.');
    if (req.headers.origin !== origin) throw new BookingError(403, 'Open the form on this site.');
    if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded')
      throw new BookingError(415, 'Unsupported format.');
    limit(req);
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > 32768) throw new BookingError(413, 'Response too long.');
      chunks.push(c);
    }
    collectForm(db, slug, new URLSearchParams(Buffer.concat(chunks).toString()));
    return send(page('Thank you', '<p>We have received your response.</p>'));
  };
}
