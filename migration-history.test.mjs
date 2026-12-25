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

import {compareMessages} from './migration-message-audit.mjs';
test('audit reports preserved differences and local-only history without exposing content',t=>{
  const dir=mkdtempSync(join(tmpdir(),'compare-'));
  const db=openStore(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true})});
  importContacts(db,[{id:'c',locationId:'test'}],{expectedLocation:'test'});
  const m={id:'m',locationId:'test',contactId:'c',conversationId:'t',body:'private sample',
    dateAdded:1000,direction:'inbound',attachments:['https://example.org/one']};
  importConversations(db,[m,{...m,id:'other',direction:''}]);
  db.exec("INSERT INTO contacts VALUES('local',NULL,'Local','','','[]',NULL); INSERT INTO conversations VALUES('lt','local'); INSERT INTO conversation_messages VALUES('lm','lt',100,'email','outbound','','','','','[]')");
  const before=db.prepare('SELECT total_changes() n').get().n;
  const r=compareMessages(db,[{...m,direction:'outbound',body:'different',attachments:[{}]},
    {...m,id:'new'}]);
  assert.deepEqual(r.differences,{direction:1,body:1,attachments:1});
  assert.deepEqual([r.changed,r.sourceOnly,r.linkedDestinationOnly,r.unlinkedDestinationOnly,
    r.targetMissingDirection,r.unsupportedAttachments],[1,1,1,1,1,1]);
  assert.equal(JSON.stringify(r).includes('private sample'),false);
  assert.throws(()=>compareMessages(db,[m,m]),/Duplicate/);
  assert.throws(()=>compareMessages(db,[{...m,locationId:'wrong'}]),/scope/);
  assert.equal(compareMessages(db,[m]).changed,0);
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before);
});
