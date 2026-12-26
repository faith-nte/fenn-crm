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
function local(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const handler = nativeForms(db, { origin, enabled: 'free-website,strategy', limit: () => {} });
  const send = async (path, params, site = origin) => {
    const req = Readable.from(params ? [Buffer.from(params.toString())] : []);
    req.method = params ? 'POST' : 'GET';
    req.headers = { origin: site, 'content-type': 'application/x-www-form-urlencoded' };
    let body;
    await handler(
      req,
      {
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
    assert.doesNotMatch(renderForm(def), /leadconnector|<script|iframe/i);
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
  const bye='bye.fenn.digital';
  const oldRoutes={[bye]:{'/':'root','/unsubscribe':'legacy'}};
  assert.throws(()=>approvedHosts(oldRoutes,bye,''));
  assert.equal(approvedHosts(oldRoutes,bye,'/unsubscribe').size,1);
  for(const path of Object.keys(oldRoutes[bye])){
    assert.match(renderJourney(bye,path),/work\.fenn\.digital\/unsubscribe/);
    assert.doesNotMatch(renderJourney(bye,path),/success|have unsubscribed/i);
  }
  assert.equal(journey(bye,'/unknown'),null);
  assert.equal(journey(host, '/other'), null);
  assert.throws(() =>
    approvedHosts(
      { 'freewebsite.fenn.digital': { '/final-step': 'a' } },
      'freewebsite.fenn.digital',
      '/forms/hosting-setup,/forms/contact',
    ),
  );
  assert.doesNotMatch(renderJourney(host, '/'), /leadconnector|<script|iframe|msgsndr/i);
  assert.match(renderJourney(host, '/', true), /admin\/forms\/contact/);
});
