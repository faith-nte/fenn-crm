import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importContacts, openStore } from './store.mjs';
import { getConversation, importConversations } from './conversations.mjs';
import { conversationMail } from './conversation-mail.mjs';

test('Gmail replies keep the verified thread, avoid repeat sends, and sync only matching messages', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'crm-email-test-'));
  const db = openStore(directory);
  context.after(() => { db.close(); rmSync(directory, { recursive:true, force:true }); });
  importContacts(db, [
    { id:'source-one',locationId:'test-location',firstName:'One',email:'one@example.com' },
    { id:'source-two',locationId:'test-location',firstName:'Two',email:'two@example.com' },
  ]);
  const first = db.prepare("SELECT id FROM contacts WHERE source_id='source-one'").get().id;
  const second = db.prepare("SELECT id FROM contacts WHERE source_id='source-two'").get().id;
  importConversations(db, [
    { id:'old-email',contactId:'source-one',conversationId:'original',locationId:'test-location',
      dateAdded:'2025-01-01',messageType:'TYPE_EMAIL',direction:'inbound',
      subject:'Earlier subject', body:'Earlier email', meta:{ smtp:{ id:'<prior@example.com>' } } },
  ]);
  const gmailMessage = (id, email, body) => ({
    id, threadId:'gmail-thread', internalDate:String(Date.now()),
    payload:{ mimeType:'text/plain', body:{ data:Buffer.from(body).toString('base64url') }, headers:[
      { name:'From',value:email }, { name:'Subject',value:'Earlier subject' },
      { name:'Message-ID',value:'<' + id + '@example.com>' },
    ] },
  });
  let attempts = 0;
  let sentRaw;
  const mail = conversationMail(db, {
    mailbox:() => 'owner@example.com',
    findMessageId:async (mailbox, id) => id === '<prior@example.com>' ? { id:'prior' } : null,
    metadata:async () => gmailMessage('prior', 'One <one@example.com>', 'Earlier email'),
    send:async (mailbox, raw, threadId) => {
      attempts++;
      sentRaw = Buffer.from(raw, 'base64url').toString('utf8');
      assert.equal(threadId,'gmail-thread');
      return { id:'gmail-outgoing', threadId };
    },
    thread:async () => ({ messages:[
      gmailMessage('prior', 'one@example.com', 'Earlier email'),
      gmailMessage('received', 'one@example.com', 'A new reply'),
      gmailMessage('third-party', 'unrelated@example.com', 'Wrong contact'),
    ] }),
  });
  assert.deepEqual(await mail.reply(first,'original','old-email'), { canReply:true,subject:'Earlier subject' });
  await assert.rejects(mail.reply(second,'original','old-email'), /Conversation not found/);
  const input = { method:'gmail',requestId:'f89a2d95-84f0-466a-aae2-22e9626839d1',contactId:first,conversationId:'original',
    replyTo:'old-email',subject:'Earlier subject',body:'A CRM reply' };
  assert.deepEqual(await mail.send(input), { conversationId:'original' });
  assert.match(sentRaw, /\r\nIn-Reply-To: <prior@example\.com>\r\n/);
  assert.equal(sentRaw.match(/^Bcc: info@m\.fenn\.digital\r?$/gm)?.length,1);
  assert.match(sentRaw, /\r\nTo: one@example\.com\r\n/);
  assert.deepEqual(await mail.send(input), { conversationId:'original' });
  assert.equal(attempts,1);
  await assert.rejects(mail.send({ ...input, body:'A different body' }), /different message/);
  assert.deepEqual(await mail.sync('original'), { linked:1 });
  assert.deepEqual(await mail.sync('original'), { linked:1 });
  assert.deepEqual(getConversation(db,'original',0).messages.map((row) => row.body).sort(),
    ['A CRM reply','A new reply','Earlier email']);
});

test('an ambiguous Gmail send is reconciled without sending twice', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'crm-email-test-'));
  const db = openStore(directory);
  context.after(() => { db.close(); rmSync(directory, { recursive:true, force:true }); });
  importContacts(db, [{ id:'source',firstName:'One',email:'one@example.com' }]);
  const contactId = db.prepare('SELECT id FROM contacts').get().id;
  let attempts = 0;
  let delivered = false;
  const mail = conversationMail(db, {
    mailbox:() => 'owner@example.com',
    findMessageId:async () => delivered ? { id:'accepted',threadId:'sent-thread' } : null,
    send:async () => { attempts++; throw new Error('Network ended before Gmail responded'); },
  });
  const input = { method:'gmail',requestId:'f89a2d95-84f0-466a-aae2-22e9626839d2',contactId,subject:'Hello',body:'A CRM email' };
  await assert.rejects(mail.send(input), /has not confirmed delivery/);
  await assert.rejects(mail.send(input), /has not been confirmed/);
  delivered = true;
  const result = await mail.send(input);
  assert.equal(attempts,1);
  assert.equal(getConversation(db,result.conversationId,0).messages[0].body,'A CRM email');
});

test('verified recipient and sender changed after automation verification are blocked before transport',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'crm-verified-recipient-'));const db=openStore(directory);t.after(()=>{db.close();rmSync(directory,{recursive:true,force:true})});
 importContacts(db,[{id:'synthetic',firstName:'Synthetic',email:'new@example.invalid'}]);
 const contactId=db.prepare('SELECT id FROM contacts').get().id;
 let attempts=0;const mail=conversationMail(db,{mailbox:()=> 'owner@example.invalid',send:async()=>{attempts++;throw Error('Unexpected transport')}});
 const m={method:'gmail',requestId:'f89a2d95-84f0-466a-aae2-22e9626839d3',contactId,subject:'Synthetic',body:'Test',expectedRecipient:'old@example.invalid',expectedMailbox:'owner@example.invalid'};
 await assert.rejects(mail.send(m),/recipient changed/);
 await assert.rejects(mail.send({...m,expectedRecipient:'new@example.invalid',expectedMailbox:'other@example.invalid'}),/sender changed/);
 assert.equal(attempts,0);
});
