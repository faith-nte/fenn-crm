import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore} from './store.mjs';
import {migrateGrowth} from './growth.mjs';
import {migrateBilling} from './stripe-billing.mjs';
import {migrateBillingNotifications} from './billing-notifications.mjs';
import {migrateOutbox} from './native-outbox.mjs';
import {migrateCrmAutomation} from './crm-automation.mjs';
import {migratePreferences} from './communication-policy.mjs';
import {migrateGraphs} from './workflow-graphs.mjs';
import {smtpService} from './smtp.mjs';
import {conversationMail} from './conversation-mail.mjs';
import {auditMailbox,recipients} from './outbound-policy.mjs';
import nodemailer from 'nodemailer';

const contact='customer@example.invalid', owner='owner@example.invalid';
const config={host:'smtp-relay.brevo.com',port:587,encryption:'STARTTLS',senderName:'Synthetic',
  sender:'sender@example.invalid',replyTo:owner,username:'mock-only',password:'mock-password'};
const draft=()=>({contactId:'qa',requestId:randomUUID(),subject:'Hello',body:'Synthetic only'});
async function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'routing-'));
  const env={CRM_SMTP_KEY:randomBytes(32).toString('base64'),CRM_SMTP_HOSTS:config.host,
    CRM_SMTP_OWNER:owner,CRM_SMTP_ENABLED:'1',CRM_SMTP_TEST:'1'};
  const sent=[],raw=[],messages=[];
  const gmail={mailbox:()=>owner,send:async(_,data)=>{
    raw.push(Buffer.from(data,'base64url').toString());
    return {id:'gmail'+raw.length,threadId:'thread'+raw.length};
  },replies:async()=>messages,metadata:async(_,id)=>messages.find(m=>m.id===id),thread:async()=>({messages})};
  const transport={verify:async()=>true,sendMail:async m=>{sent.push(m);return {accepted:m.envelope.to}}};
  const f={env,sent,raw,messages,transport,gmail};
  function start(){
    f.db?.close();
    const db=f.db=openStore(dir);
    for(const migrate of [migrateGrowth,migrateBilling,migrateBillingNotifications,migrateOutbox,migrateCrmAutomation,migratePreferences,migrateGraphs])migrate(db);
    f.smtp=smtpService(db,{env,inbox:gmail.mailbox,resolve:async()=>[{address:'8.8.8.8'}],createTransport:()=>transport});
    f.mail=conversationMail(db,gmail,f.smtp);
  }
  start();f.restart=start;
  t.after(()=>{f.db.close();rmSync(dir,{recursive:true,force:true})});
  for(const [id,email] of [['qa',contact],['owner',owner],['audit',auditMailbox]])
    f.db.prepare("INSERT INTO contacts(id,name,email,phone,tags) VALUES(?,?,?,'','[]')").run(id,id,email);
  f.smtp.save(config);await f.smtp.verify();await f.smtp.ownerTest({requestId:randomUUID(),confirmation:'SEND TEST'});
  return f;
}

test('SMTP default persists, hides BCC from MIME, files manual and automatic history and preserves reply headers',async t=>{
  const f=await setup(t);
  const before=f.smtp.status();
  f.restart();
  assert.deepEqual(f.smtp.status(),before);
  assert.ok(before.verifiedAt&&before.testedAt&&before.ready);
  const input=draft(),result=await f.mail.send(input);
  assert.deepEqual(await f.mail.send(input),result);
  const parent=f.db.prepare('SELECT id FROM conversation_messages WHERE conversation_id=?').get(result.conversationId);
  await f.mail.send({...draft(),...result,replyTo:parent.id});
  await f.smtp.send({...draft(),expectedMailbox:config.sender,expectedRecipient:contact,method:'gmail'});
  assert.equal(f.sent.length,4);
  assert.equal(f.raw.length,0);
  assert.equal(f.sent[2].inReplyTo,f.sent[1].messageId);
  assert.deepEqual(f.sent[2].references,[f.sent[1].messageId]);
  assert.equal(f.db.prepare("SELECT count(*) n FROM conversation_messages WHERE direction='outbound'").get().n,4);
  for(const message of f.sent){
    assert.deepEqual(message.envelope.to,[message.to.address,auditMailbox]);
    const rendered=await nodemailer.createTransport({streamTransport:true,buffer:true}).sendMail(message);
    assert.ok(!rendered.message.toString().includes(auditMailbox));
  }
});

test('Gmail is manual only, BCC once, no replay across providers, no fallback on partial SMTP acceptance',async t=>{
  const f=await setup(t);
  const input=draft();
  f.transport.sendMail=async m=>({accepted:[m.to.address],rejected:[auditMailbox]});
  await assert.rejects(f.mail.send(input),/unconfirmed/);
  await assert.rejects(f.mail.send(input),/review/);
  await assert.rejects(f.mail.send({...input,method:'gmail'}),/existing SMTP/);
  await assert.rejects(f.mail.send({...draft(),method:'gmail',automated:true}),/manual/);
  assert.equal(f.raw.length,0);
  const manual={...draft(),method:'gmail',bcc:[auditMailbox,'other@example.invalid']};
  await f.mail.send(manual);
  assert.equal(f.raw[0].match(/^Bcc: info@m\.fenn\.digital\r?$/gm)?.length,1);
  assert.ok(!f.raw[0].includes('other@'));
  await assert.rejects(f.mail.send({...manual,method:'smtp'}),/reconciliation/);
  await f.mail.send({...draft(),method:'gmail',contactId:'audit'});
  assert.equal(f.raw[1].split(auditMailbox).length,2);
  assert.deepEqual(recipients(auditMailbox.toUpperCase()).bcc,[]);
});

test('SMTP sync links only matching references and sender, ignores BCC, emits a single customer reply across repeated refreshes',async t=>{
  const f=await setup(t);
  const {conversationId}=await f.mail.send(draft());
  const id=f.sent[1].messageId;
  function inbound(key,from,mid,ref,extra=[]){
    return {id:key,threadId:'newthread',internalDate:String(Date.now()+100),payload:{mimeType:'text/plain',
      body:{data:Buffer.from(key).toString('base64url')},headers:[{name:'From',value:from},{name:'Message-ID',value:mid},
        {name:'Subject',value:'Hello'},{name:'In-Reply-To',value:ref},...extra]}};
  }
  f.messages.push(inbound('bcc',contact,id,id),inbound('rewritten',contact,'<copy@example.invalid>',id,[{name:'X-Fenn-Outbound',value:'1'}]),
    inbound('other','other@example.invalid','<other@example.invalid>',id));
  assert.equal((await f.mail.sync(conversationId)).linked,0);
  f.messages.push(inbound('reply',contact,'<reply@example.invalid>',id));
  for(let i=0;i<2;i++)assert.equal((await f.mail.sync(conversationId)).linked,1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM conversation_messages WHERE conversation_id=?').get(conversationId).n,2);
  for(const type of ['email.received','customer.replied'])
    assert.equal(f.db.prepare('SELECT count(*) n FROM native_outbox WHERE type=?').get(type).n,1);
});

test('Reply-To mismatch warns without blocking default SMTP or explicit manual Gmail',async t=>{
  const f=await setup(t);
  f.gmail.mailbox=()=> 'different@example.invalid';f.restart();
  assert.equal(f.smtp.status().verified,true);
  assert.match(f.smtp.status().routeWarning,/may not appear in Gmail/);
  assert.equal(f.smtp.status().ready,true);
  assert.equal(f.smtp.status().manualReady,true);
  await f.mail.send(draft());
  assert.equal(f.sent.at(-1).replyTo,owner);
  assert.deepEqual(f.sent.at(-1).envelope.to,[contact,auditMailbox]);
  assert.equal(f.raw.length,0);
  await f.mail.send({...draft(),method:'gmail'});
  assert.equal(f.raw.length,1);
  f.env.CRM_SMTP_VERIFIED_ROUTE=owner+'->different@example.invalid';
  assert.equal(f.smtp.status().ready,true);
  assert.equal(f.smtp.status().routeWarning,'');
  f.env.CRM_SMTP_ENABLED='0';
  await assert.rejects(f.mail.send(draft()),/blocked/);
  assert.equal(f.raw.length,1);
  f.smtp.disconnect();
  f.restart();assert.equal(f.smtp.status().stored,false);
});
