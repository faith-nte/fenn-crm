// No network calls or token decoding. Keep source URLs in private operator input.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const clickPath = '/v1/smtp_email/event/clicked';
const prefix = 'https://crm.fenn.digital';
const digest = (target) => createHash('sha256').update(target).digest('hex');
const optout = 'https://work.fenn.digital/unsubscribe';

function destinations(routes) {
  const approved = new Set([optout]);
  for (const host of ['meet', 'seo', 'leadgen', 'freewebsite']) {
    const domain = host + '.fenn.digital';
    for (const path of Object.keys(routes[domain] || {})) {
      if (/^\/[a-zA-Z0-9_-]*$/.test(path)) approved.add('https://' + domain + path);
    }
  }
  return approved;
}

export function reviewLinks(rows, routes, compile = false) {
  if (!Array.isArray(rows) || !rows.length) throw Error('Missing reviewed links');
  const allowed = destinations(routes),
    index = new Map();
  for (const row of rows) {
    if (!allowed.has(row?.destination)) throw Error('Destination is outside the approved inventory');
    let key = row.digest;
    if (compile) {
      if (
        typeof row.url !== 'string' ||
        !row.url.startsWith(prefix + clickPath + '?') ||
        row.url.endsWith('?') ||
        /[\s#]/.test(row.url) ||
        row.url.includes('&amp;')
      )
        throw Error('Invalid source link');
      const parsed = new URL(row.url);
      key = digest(parsed.pathname + parsed.search);
    }
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || index.has(key))
      throw Error('Missing or duplicate link digest');
    index.set(key, row.destination);
  }
  return index;
}
export function routeClick(index, target, res) {
  const headers = {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy':
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  const location = index.get(digest(target));
  if (location) return res.writeHead(302, { ...headers, Location: location }).end();
  return res
    .writeHead(404, { ...headers, 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      '<!doctype html><html lang="en-GB"><title>Fenn Digital</title><meta name="viewport" content="width=device-width,initial-scale=1"><main><h1>We could not identify this link</h1><p>Your preferences have not changed.</p><a href="' +
        optout +
        '">Unsubscribe from marketing emails</a><p>For help with an old link, contact info@fenn.digital.</p></main></html>',
    );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const routes = JSON.parse(readFileSync(process.argv[2], 'utf8')).publicRoutes;
    const index = reviewLinks(JSON.parse(readFileSync(0, 'utf8')), routes, true);
    console.log(JSON.stringify([...index].map(([digest, destination]) => ({ digest, destination }))));
  } catch {
    console.error(
      'Cannot compile private click map. Check input, unique URLs and approved destinations.',
    );
    process.exitCode = 1;
  }
}
