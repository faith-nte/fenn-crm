import { readFileSync } from 'node:fs';
import { archive, openStore } from './store.mjs';
import { importConversations, readConversationArchive } from './conversations.mjs';

process.umask(0o077);
const file = process.argv[2];
const messages = file
  ? JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8'))
  : readConversationArchive(archive);
const db = openStore();
try { console.log(JSON.stringify(importConversations(db, messages))); }
finally { db.close(); }
