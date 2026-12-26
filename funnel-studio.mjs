import { page, escapeHTML as esc } from './native-forms.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { journey } from './funnel-pages.mjs';
import { forms } from './form-definitions.mjs';
import { services } from './booking-profiles.mjs';
import { BookingError } from './calendar.mjs';

const hosts = ['seo', 'freewebsite', 'meet', 'leadgen', 'bye'].map((x) => x + '.fenn.digital');
const targets = Object.fromEntries([
  ...Array.from(forms, ([k, v]) => ['/forms/' + k, v.title]),
  ...Array.from(services, ([k, v]) => ['/book/' + k, v[0]]),
  ['/unsubscribe', 'Email preferences'],
]);
const fail = (message, status = 400) => {
  throw new BookingError(status, message);
};
const clean = (s, n) =>
  typeof s === 'string' && s.trim() && s.length <= n
    ? s.trim()
    : fail('Check the length of each field.');
export function sourcePages(routes) {
  const pages = [];
  for (const host of hosts)
    for (const path of Object.keys(routes[host] || {})) {
      const data = journey(host, path);
      if (!data) continue;
      const [title, copy, ...links] = data;
      pages.push({
        host,
        path,
        title,
        blocks: [
          { kind: 'text', text: copy },
          ...links.map(([target, text]) => ({ kind: 'button', text, target })),
        ],
        revision: 0,
        source: true,
      });
    }
  return pages;
}
export function studio(db, directory) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS funnel_drafts(host TEXT,path TEXT,revision INTEGER,content TEXT,PRIMARY KEY(host,path))',
  );
  function list() {
    const routes = directory
      ? JSON.parse(readFileSync(join(directory, 'routes.json'), 'utf8')).publicRoutes
      : {};
    const pages = sourcePages(routes);
    for (const row of db.prepare('SELECT * FROM funnel_drafts ORDER BY rowid').all()) {
      const old = pages.find((p) => p.host === row.host && p.path === row.path);
      const draft = {
        ...JSON.parse(row.content),
        host: row.host,
        path: row.path,
        revision: row.revision,
      };
      if (old) Object.assign(old, draft);
      else pages.push(draft);
    }
    return {
      pages,
      hosts,
      targets: {
        ...targets,
        ...Object.fromEntries(
          pages
            .filter((p) => !p.host.startsWith('bye.'))
            .map((p) => ['/next/' + p.host + p.path, p.title + ' · ' + p.host + p.path]),
        ),
      },
    };
  }
  function save({ host, path, revision, title, blocks, source }) {
    if (
      !hosts.includes(host) ||
      typeof path !== 'string' ||
      !/^\/[a-z0-9-]{0,140}$/.test(path) ||
      !Number.isSafeInteger(revision) ||
      revision < 0
    )
      fail('Choose a valid address.');
    const state = list();
    const existing = state.pages.find((p) => p.host === host && p.path === path);
    if ((existing?.revision ?? 0) !== revision || !!existing?.source !== !!source)
      fail('This page changed or the address is taken. Reload to see the latest version.', 409);
    if (!Array.isArray(blocks) || !blocks.length || blocks.length > 30)
      fail('Use between 1 and 30 sections.');
    const content = {
      title: clean(title, 120),
      blocks: blocks.map((b) => {
        if (!b || !['heading', 'text', 'button'].includes(b.kind)) fail('Invalid section.');
        const text = clean(b.text, b.kind === 'text' ? 3000 : 120);
        if (b.kind !== 'button') return { kind: b.kind, text };
        if (
          typeof b.target !== 'string' ||
          !Object.hasOwn(state.targets, b.target) ||
          b.target === '/next/' + host + path
        )
          fail('Choose a Fenn destination.');
        return { kind: 'button', target: b.target, text };
      }),
    };
    if (
      host === 'bye.fenn.digital' &&
      (!existing?.source ||
        !content.blocks.some((b) => b.target === '/unsubscribe') ||
        content.blocks.some((b) => b.target && b.target !== '/unsubscribe'))
    )
      fail('Preserve the email preferences link.');
    const args = [JSON.stringify(content), host, path];
    const result = revision
      ? db
          .prepare(
            'UPDATE funnel_drafts SET content=?,revision=revision+1 WHERE host=? AND path=? AND revision=?',
          )
          .run(...args, revision)
      : db
          .prepare('INSERT OR IGNORE INTO funnel_drafts(content,host,path,revision) VALUES(?,?,?,1)')
          .run(...args);
    if (!result.changes) fail('Reload the current draft before saving.', 409);
    return list();
  }
  function preview(key) {
    const { pages, targets } = list(),
      p = pages.find((r) => r.host + r.path === key);
    if (!p) fail('Unknown page.', 404);
    const content = p.blocks
      .map(({ kind, text, target }) => {
        if (kind === 'heading') return '<h2>' + esc(text) + '</h2>';
        if (kind === 'text') return '<p>' + esc(text).replaceAll('\n', '<br>') + '</p>';
        if (!Object.hasOwn(targets, target)) return '<p>Destination unavailable</p>';
        const href = target.startsWith('/forms/')
          ? '/admin' + target
          : target.startsWith('/next/')
            ? '/admin/funnels/preview?key=' + encodeURIComponent(target.slice(6))
            : null;
        return href
          ? '<a class="cta" href="' + esc(href) + '">' + esc(text) + '</a>'
          : '<p><b>' + esc(text) + '</b> · ' + esc(target) + ' (preview only)</p>';
      })
      .join('');
    return page(
      p.title,
      '<p>Private preview · <a href="/admin/funnels">Back to editor</a></p>' + content,
    );
  }
  return { list, save, preview };
}
