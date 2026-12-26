import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { forms } from './form-definitions.mjs';
import { collectForm, nativeForms, renderForm } from './native-forms.mjs';
import { approvedHosts, renderJourney, journey } from './funnel-pages.mjs';
import { Readable } from 'node:stream';

const origin = 'https://work.fenn.digital';
const payload = () =>
  new URLSearchParams({
    id: randomUUID(),
    f0: '<script>test</script>',
    f1: 'Test',
    f2: 'test@example.invalid',
    f3: 'Synthetic clinic',
  });
function local(t, store) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const handler = nativeForms(db, {
    origin,
    assets: store?.(db),
    enabled: 'free-website,strategy',
    limit: () => {},
  });
  const send = async (path, params, site = origin, mime = 'application/x-www-form-urlencoded') => {
    const req = Readable.from(params ? [Buffer.from(params.toString())] : []);
    req.method = params ? 'POST' : 'GET';
    req.headers = { origin: site, 'content-type': mime };
    let body;
    await handler(
      req,
      {
        setHeader() {},
        writeHead() {
          return this;
        },
        end(v) {
          body = v;
        },
      },
      new URL(path, origin),
    );
    return body;
  };
  return { db, send };
}
test('all 16 native previews are inert, held and unlisted forms stay private', async (t) => {
  const { send } = local(t);
  assert.equal(forms.size, 16);
  for (const [slug, def] of forms) {
    assert.match(await send('/admin/forms/' + slug), /fieldset disabled/);
    assert.doesNotMatch(renderForm(def, true), /leadconnector|<script|iframe/i);
    await assert.rejects(send('/admin/forms/' + slug, payload()), { status: 405 });
    if (slug !== 'free-website') await assert.rejects(send('/forms/' + slug), { status: 404 });
  }
});
test('one submission is saved once, escaped for review and separated from CRM automation', async (t) => {
  const { db, send } = local(t),
    url = '/forms/free-website',
    params = payload();
  assert.match(await send(url), /Clinic or business name/);
  await assert.rejects(send(url, params, 'https://other.invalid'), { status: 403 });
  for (let i = 0; i < 2; i++) assert.match(await send(url, params), /Thank you/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM form_responses').get().n, 1);
  const review = await send('/admin/forms');
  assert.match(review, /&lt;script&gt;/);
  assert.doesNotMatch(review, /<script>/);
  params.set('f2', 'another@example.invalid');
  await assert.rejects(send(url, params), { status: 409 });
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n, 1);
});
test('required fields, consent injection, duplicate keys, invalid choices and oversize submissions are rejected', async (t) => {
  const { db, send } = local(t);
  for (const [k, v] of [
    ['f2', 'bad'],
    ['f3', ' '],
    ['marketingConsent', 'true'],
    ['f0', 'a'.repeat(255)],
  ]) {
    const p = payload();
    p.set(k, v);
    assert.throws(() => collectForm(db, 'free-website', p), { status: 400 });
  }
  const p = payload();
  p.append('f2', 'another@example.invalid');
  assert.throws(() => collectForm(db, 'free-website', p), { status: 400 });
  const feedback = new URLSearchParams({
    id: randomUUID(),
    f0: 'a@example.invalid',
    f1: '6',
    f2: '5',
    f3: 'Great',
  });
  assert.throws(() => collectForm(db, 'client-feedback', feedback), { status: 400 });
  feedback.set('f1', '4');
  assert.equal(collectForm(db, 'client-feedback', feedback), 1);
  await assert.rejects(send('/forms/free-website', 'x'.repeat(33000)), { status: 413 });
});
test('host activation checks every path and target and rejects legacy opt-out substitutes', () => {
  const host = 'leadgen.fenn.digital',
    routes = { [host]: { '/': 'a', '/schedule': 'b' } };
  assert.equal(approvedHosts(routes).size, 0);
  assert.throws(() => approvedHosts(routes, host, '/forms/contact'));
  assert.equal(approvedHosts(routes, host, '/forms/contact,/book/never-miss-a-call').size, 1);
  const bye = 'bye.fenn.digital';
  const oldRoutes = { [bye]: { '/': 'root', '/unsubscribe': 'legacy' } };
  assert.throws(() => approvedHosts(oldRoutes, bye, ''));
  assert.equal(approvedHosts(oldRoutes, bye, '/unsubscribe').size, 1);
  for (const path of Object.keys(oldRoutes[bye])) {
    assert.match(renderJourney(bye, path), /work\.fenn\.digital\/unsubscribe/);
    assert.doesNotMatch(renderJourney(bye, path), /success|have unsubscribed/i);
  }
  assert.equal(journey(bye, '/unknown'), null);
  assert.equal(journey(host, '/other'), null);
  assert.throws(() =>
    approvedHosts(
      { 'freewebsite.fenn.digital': { '/added-to-hosting': 'a' } },
      'freewebsite.fenn.digital',
      '/forms/contact',
    ),
  );
  assert.doesNotMatch(renderJourney(host, '/'), /leadconnector|<script|iframe|msgsndr/i);
  assert.match(renderJourney(host, '/', true), /admin\/forms\/contact/);
});

import { widgetForms, verifiedWidget } from './form-definitions.mjs';
test('all 16 public widget aliases require an approved native destination and honour holds', () => {
  assert.equal(widgetForms.size, 16);
  assert.deepEqual(new Set(widgetForms.values()), new Set(forms.keys()));
  for (const [key, slug] of widgetForms) {
    const path = '/widget/form/' + key;
    const def = forms.get(slug);
    const targets = new Set(['/forms/' + slug]);
    assert.equal(verifiedWidget(path, new Set()), null);
    if (def.booking) {
      assert.equal(verifiedWidget(path, targets), null);
      targets.add('/book/' + def.booking);
    }
    assert.equal(verifiedWidget(path, targets), def.hold ? null : '/forms/' + slug);
    assert.equal(verifiedWidget(path + 'junk', targets), null);
  }
});
test('booking handoffs require an available calendar and never forward form data', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let ready = false;
  const handler = nativeForms(db, {
    origin,
    enabled: 'seo-guide,website-optin,hosting-setup',
    bookingReady: () => ready,
    limit: () => {},
  });
  for (const [slug, booking, fields] of [
    [
      'seo-guide',
      'local-seo',
      { f1: 'test@example.invalid', f2: '01234567890', f3: 'Synthetic', f4: 'Oxford' },
    ],
    [
      'website-optin',
      'website-consultation',
      { f1: '01234567890', f2: 'test@example.invalid', f3: 'Building a website in 7 days' },
    ],
  ]) {
    ready = false;
    const url = new URL('/forms/' + slug, origin);
    const data = new URLSearchParams({ id: randomUUID(), ...fields });
    const submit = async () => {
      const req = Object.assign(Readable.from([Buffer.from(data.toString())]), {
        method: 'POST',
        headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
      });
      let result;
      await handler(
        req,
        {
          writeHead(status, h) {
            result = { status, ...h };
            return this;
          },
          end() {},
        },
        url,
      );
      return result;
    };
    await assert.rejects(submit(), { status: 404 });
    ready = true;
    for (let i = 0; i < 2; i++) {
      const r = await submit();
      assert.equal(r.status, 303);
      assert.equal(r.Location, '/book/' + booking);
      assert.equal(r['Referrer-Policy'], 'no-referrer');
    }
    assert.equal(db.prepare('SELECT count(*) n FROM form_responses WHERE form=?').get(slug).n, 1);
  }
  assert.throws(
    () =>
      collectForm(
        db,
        'website-optin',
        new URLSearchParams({
          id: randomUUID(),
          f1: '01234567890',
          f2: 'test@example.invalid',
          f3: 'fake',
        }),
      ),
    { status: 400 },
  );
});
test('message choices are separate, unchecked and held pending qualification review', (t) => {
  const { db } = local(t);
  for (const slug of ['practice-seo', 'real-estate-seo']) {
    const html = renderForm(forms.get(slug), true);
    assert.match(html, /name="serviceMessages"/);
    assert.match(html, /name="marketingMessages"/);
    assert.doesNotMatch(html, /\schecked/);
    assert.throws(() => collectForm(db, slug, payload()), { status: 400 });
  }
  assert.equal(db.prepare('SELECT count(*) n FROM form_responses').get().n, 0);
});

import { assetStore } from './form-assets.mjs';
const config = {
  CRM_FORM_S3_VERIFIED: '1',
  CRM_FORM_S3_BUCKET: 'synthetic-intake',
  CRM_FORM_S3_REGION: 'eu-west-2',
  CRM_FORM_S3_ACCESS_KEY: 'fixture',
  CRM_FORM_S3_SECRET_KEY: 'fixture',
};
const photo = { slot: 0, type: 'image/jpeg', size: 512 };
test('private upload is disabled by default and signed offline for a single key, type, encryption and size', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.equal(assetStore(db, {}), null);
  assert.throws(() => assetStore(db, { ...config, CRM_FORM_S3_BUCKET: 'database-backups' }));
  const storage = assetStore(db, config);
  for (const files of [
    [],
    [photo, photo],
    [{ ...photo, slot: 1 }],
    [{ ...photo, size: 10485761 }],
    [{ ...photo, type: 'image/svg+xml' }],
    Array(6).fill(photo),
  ]) {
    await assert.rejects(storage.issue('strategy', randomUUID(), files), { status: 400 });
  }
  const { posts } = await storage.issue('seo-intake', randomUUID(), [photo, photo]);
  assert.equal(posts.length, 2);
  assert.notEqual(posts[0].fields.key, posts[1].fields.key);
  const policy = JSON.parse(Buffer.from(posts[0].fields.Policy, 'base64')).conditions;
  for (const c of [
    { 'Content-Type': photo.type },
    { 'x-amz-server-side-encryption': 'AES256' },
    { key: posts[0].fields.key },
    ['content-length-range', 512, 512],
  ]) {
    assert.ok(policy.some((v) => JSON.stringify(v) === JSON.stringify(c)));
  }
});
test('upload receipts are bound to one form response and a verified object version', async (t) => {
  let meta;
  const { db, send } = local(t, (d) =>
    assetStore(d, config, {
      sign: async () => ({ url: 'https://synthetic-intake.s3.eu-west-2.amazonaws.com/' }),
      head: async () => {
        if (!meta) throw Error();
        return meta;
      },
    }),
  );
  const path = '/forms/strategy',
    id = randomUUID(),
    params = new URLSearchParams({ id, f0: 'test@example.invalid' });
  forms.get('strategy').fields.forEach((label, i) => {
    if (i && label.endsWith('*')) params.set('f' + i, 'Example');
  });
  assert.match(await send(path), /form-assets.js/);
  await assert.rejects(send(path, params), { status: 400 });
  const issue = (site) =>
    send(path + '/uploads', JSON.stringify({ id, files: [photo] }), site, 'application/json');
  await assert.rejects(issue('https://example.invalid'), { status: 403 });
  const { ticket } = JSON.parse(await issue(origin));
  params.set('ticket', ticket);
  await assert.rejects(send(path, params), { status: 409 });
  const valid = {
    ContentType: photo.type,
    ContentLength: 512,
    VersionId: 'verified-version',
    ServerSideEncryption: 'AES256',
  };
  for (const change of [
    { VersionId: 'null' },
    { ContentLength: 12 },
    { ContentType: 'text/html' },
    { ServerSideEncryption: null },
  ]) {
    meta = { ...valid, ...change };
    await assert.rejects(send(path, params), { status: 400 });
  }
  assert.equal(db.prepare('select count(*) n from form_responses').get().n, 0);
  meta = valid;
  for (let i = 0; i < 2; i++) assert.match(await send(path, params), /Thank you/);
  assert.match(await send('/admin/forms'), /verified-version/);
  params.set('id', randomUUID());
  await assert.rejects(send(path, params), { status: 400 });
  assert.equal(db.prepare('select count(*) n from form_responses').get().n, 1);
});
