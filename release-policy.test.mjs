import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const cwd = fileURLToPath(new URL('.', import.meta.url));
const samples = [
  '.npm/cache', '.env', '.env.production', 'ops/.env.local', '.data/crm.sqlite-wal',
  'crm.sqlite', 'crm.sqlite-shm', 'crm.db', 'snapshot.sqlite3',
  'exports/contacts.csv', 'logs/service.log', 'backups/source.tar.gz',
  'users.json', 'secrets/smtp', 'booking-management-key', 'admin-password', 'db-encryption-key',
  'credentials.pem', 'deploy.key', 'node_modules/module/index.js',
  'crm.env', 'crm.env.bak', 'id_ed25519', 'id_rsa', 'crm.sqlite-journal',
  'systemd/service.env', 'runtime/session.json', 'settings.env.local'
];

test('release excludes local credentials, exports, database sidecars and recovery files', t => {
  if (!existsSync(new URL('.git', import.meta.url))) {
    if (process.env.FENN_TEST_BASELINE) assert.fail('CI requires a Git checkout');
    return t.skip('Source archive has no Git index');
  }
  const git = (args, input) => {
    const r = spawnSync('git', ['-c', 'core.excludesFile=/dev/null', ...args],
      { cwd, input, encoding: 'utf8' });
    assert.equal(r.status, 0, 'Git release policy failed: ' + args[0]);
    return r.stdout.split('\0').filter(Boolean);
  };
  const ignored = new Set(git(['check-ignore','--no-index','-z','--stdin'], samples.join('\0')+'\0'));
  for (const sample of samples) assert.ok(ignored.has(sample), 'Missing ignore rule for ' + sample);
  // Also catch forced additions and paths already tracked before an ignore rule was added.
  const tracked = git(['ls-files','-ci','--exclude-per-directory=.gitignore','-z']);
  assert.equal(tracked.length, 0, 'Ignored files in Git index. Inspect git ls-files -ci --exclude-per-directory=.gitignore locally.');
});
