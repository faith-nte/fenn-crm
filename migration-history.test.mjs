import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore, importContacts } from './store.mjs';
import { importConversations } from './conversations.mjs';

test('insert-only history preserves stored messages and rolls back invalid batches', t => {
  const dir = mkdtempSync(join(tmpdir(),'history-'));
  const db = openStore(dir);
  t.after(() => { db.close(); rmSync(dir,{recursive:true}); });
  importContacts(db,[{id:'c',locationId:'test'}],{expectedLocation:'test'});
  const msg = {id:'m',contactId:'c',locationId:'test',conversationId:'thread',
    dateAdded:12345,body:'latest',attachments:['https://example.org/file']};
  const run = rows => importConversations(db,rows,{insertOnly:true});
  assert.equal(run([msg]).added,1);
  const read = () => db.prepare('SELECT * FROM conversation_messages').all();
  const before = read();
  assert.equal(run([{...msg,body:'older',attachments:[]}]).preserved,1);
  for (const patch of [{contactId:'absent'},{attachments:[{}]},{locationId:'other'},
    {id:'m',conversationId:'other'}]) {
    assert.throws(() => run([{...msg,id:'fresh'},{...msg,id:'bad',...patch}]));
    assert.deepEqual(read(),before);
  }
});
