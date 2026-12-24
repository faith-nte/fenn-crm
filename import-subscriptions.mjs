import { readFileSync } from 'node:fs';
import { archive, openStore } from './store.mjs';
import { importSubscriptions, readSubscriptionArchive } from './subscriptions.mjs';

process.umask(0o077);
const file = process.argv[2];
const snapshot = file
  ? JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'))
  : readSubscriptionArchive(archive);
const db = openStore();
try { console.log(JSON.stringify(importSubscriptions(db, snapshot))); }
finally { db.close(); }
