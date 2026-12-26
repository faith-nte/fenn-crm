import { randomUUID } from 'node:crypto';
import { BookingError } from './calendar.mjs';

const website = [
  'Homepage photo',
  'About page photo',
  'Services photo',
  'Contact page photo',
  'Additional photo or PDF',
];
export const assetGroups = new Map([
  ['strategy', website],
  ['freedom', website],
  ['seo-intake', ['Clinic or team photos']],
]);
const types = ['image/jpeg', 'image/png'];
const max = 10 * 1024 * 1024;
const valid = (id) => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
const reject = () => {
  throw new BookingError(400, 'Check the requested files and try again.');
};

export function assetControls(slug, preview) {
  const labels = assetGroups.get(slug);
  if (!labels) return '';
  return (
    '<fieldset><legend>Files</legend><p>Upload only authorised files. Do not include patient information. Maximum 10 MB each.</p>' +
    labels
      .map(
        (label, i) =>
          '<label>' +
          label +
          (i === 0 ? ' *' : '') +
          '<input type="file" data-slot="' +
          i +
          '" accept="image/jpeg,image/png' +
          (i === 4 ? ',application/pdf' : '') +
          '" ' +
          (slug === 'seo-intake' ? 'multiple' : '') +
          (i === 0 ? ' required' : '') +
          '></label>',
      )
      .join('') +
    '</fieldset><p role="status" id="upload-status"></p>' +
    (preview
      ? ''
      : '<noscript>Please enable JavaScript to upload files.</noscript><script src="/form-assets.js" defer></script>')
  );
}

export function assetStore(db, env, transport) {
  if (env.CRM_FORM_S3_VERIFIED !== '1') return null;
  const bucket = env.CRM_FORM_S3_BUCKET,
    region = env.CRM_FORM_S3_REGION;
  if (
    /backup/i.test(bucket) ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket || '') ||
    !/^eu-[a-z]+-[1-9]$/.test(region || '') ||
    !env.CRM_FORM_S3_ACCESS_KEY ||
    !env.CRM_FORM_S3_SECRET_KEY
  )
    throw Error('Missing private upload configuration');
  const origin = 'https://' + bucket + '.s3.' + region + '.amazonaws.com';
  db.exec(
    'CREATE TABLE IF NOT EXISTS upload_receipts(ticket TEXT PRIMARY KEY,submission TEXT,slug TEXT,expires INTEGER,files TEXT)',
  );
  let sdk;
  async function client() {
    if (transport) return transport;
    if (!sdk)
      sdk = Promise.all([import('@aws-sdk/client-s3'), import('@aws-sdk/s3-presigned-post')]).then(
        ([{ S3Client, HeadObjectCommand }, { createPresignedPost }]) => {
          const c = new S3Client({
            region,
            credentials: {
              accessKeyId: env.CRM_FORM_S3_ACCESS_KEY,
              secretAccessKey: env.CRM_FORM_S3_SECRET_KEY,
              sessionToken: env.CRM_FORM_S3_TOKEN || undefined,
            },
          });
          return {
            sign: (o) => createPresignedPost(c, o),
            head: (o) => c.send(new HeadObjectCommand(o)),
          };
        },
      );
    return sdk;
  }
  async function issue(slug, id, files) {
    const labels = assetGroups.get(slug);
    if (!labels || !valid(id) || !Array.isArray(files) || files.length < 1 || files.length > 5) reject();
    const seen = new Set();
    const plan = files.map((f) => {
      if (
        !f ||
        !Number.isInteger(f.slot) ||
        !labels[f.slot] ||
        (seen.has(f.slot) && slug !== 'seo-intake') ||
        !Number.isInteger(f.size) ||
        f.size < 1 ||
        f.size > max ||
        !(types.includes(f.type) || (f.slot === 4 && f.type === 'application/pdf'))
      )
        reject();
      seen.add(f.slot);
      return { slot: f.slot, type: f.type, size: f.size, key: 'intake/' + slug + '/' + randomUUID() };
    });
    if (!seen.has(0)) reject();
    const api = await client();
    const posts = await Promise.all(
      plan.map((f) =>
        api.sign({
          Bucket: bucket,
          Key: f.key,
          Expires: 300,
          Fields: {
            'Content-Type': f.type,
            'x-amz-server-side-encryption': 'AES256',
            'Content-Disposition': 'attachment',
          },
          Conditions: [['content-length-range', f.size, f.size]],
        }),
      ),
    );
    if (posts.some((p) => new URL(p.url).origin !== origin)) throw Error('Unexpected storage origin');
    const ticket = randomUUID();
    db.prepare('DELETE FROM upload_receipts WHERE expires<?').run(Date.now());
    db.prepare('INSERT INTO upload_receipts VALUES(?,?,?,?,?)').run(
      ticket,
      id,
      slug,
      Date.now() + 900000,
      JSON.stringify(plan),
    );
    return { ticket, posts };
  }
  async function verify(slug, id, ticket) {
    if (!valid(id) || !valid(ticket)) reject();
    const row = db
      .prepare('SELECT * FROM upload_receipts WHERE ticket=? AND submission=? AND slug=? AND expires>?')
      .get(ticket, id, slug, Date.now());
    if (!row) reject();
    const api = await client();
    return Promise.all(
      JSON.parse(row.files).map(async (file) => {
        let meta;
        try {
          meta = await api.head({ Bucket: bucket, Key: file.key });
        } catch {
          throw new BookingError(409, 'Upload incomplete. Please try again.');
        }
        if (
          meta.ContentType !== file.type ||
          meta.ContentLength !== file.size ||
          !meta.VersionId ||
          meta.VersionId === 'null' ||
          meta.ServerSideEncryption !== 'AES256'
        )
          reject();
        return [assetGroups.get(slug)[file.slot], file.key + ' · Version ' + meta.VersionId];
      }),
    );
  }
  return { origin, issue, verify };
}
