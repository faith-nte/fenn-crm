import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes,randomUUID} from 'node:crypto';
import {smtpService,postmarkEvent} from './smtp.mjs';
import {migratePreferences,setPreferences} from './communication-policy.mjs';

const settings={host:'relay.example.invalid',port:587,encryption:'STARTTLS',
  username:'synthetic-login',password:'synthetic-password',senderName:'Synthetic CRM',
  sender:'notices@example.invalid',replyTo:'support@example.invalid'};
const message={requestId:'job1',expectedMailbox:settings.sender,contactId:'person',
  expectedRecipient:'person@example.invalid',subject:'Example',body:'Synthetic content'};
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE gmail_delivery(request_id TEXT);
    CREATE TABLE contacts(id TEXT PRIMARY KEY,email,archive,phone);
    INSERT INTO contacts VALUES('owner','owner@example.invalid',null,''),('person','person@example.invalid',null,'');
    CREATE TABLE marketing_permissions(contact_id,permitted,recorded_at,evidence);`);
  migratePreferences(db);
  const env={CRM_SMTP_KEY:randomBytes(32).toString('base64'),CRM_SMTP_HOSTS:settings.host+',other.example.invalid',
    CRM_SMTP_ENABLED:'1',CRM_SMTP_TEST:'1',CRM_SMTP_OWNER:'owner@example.invalid',
    CRM_POSTMARK_WEBHOOK_SECRET:randomBytes(32).toString('hex')};
  const calls=[],options=[];
  const mock={ip:'8.8.8.8',async verify(){return true},async sendMail(m){
    calls.push(m);
    if(mock.error)throw mock.error;
    return {accepted:m.envelope.to};
  }};
  const start=()=>smtpService(db,{env,resolve:async()=>[{address:mock.ip}],createTransport:o=>{options.push(o);return mock}});
  const smtp=start();
  const ownerTest=()=>smtp.ownerTest({requestId:randomUUID(),confirmation:'SEND TEST',to:message.expectedRecipient});
  async function activate(){
    smtp.save(settings);
    await smtp.verify();
    await ownerTest();
    assert.equal(smtp.mailbox(),settings.sender);
  }
  return {db,env,mock,start,smtp,calls,options,ownerTest,activate};
}
test('SMTP settings are encrypted, credentials write-only, edits and key loss block delivery',async t=>{
  const {db,smtp,env,start,activate,calls}=fixture(t);
  await assert.rejects(smtp.send(message),/blocked/);
  assert.equal(calls.length,0);
  await activate();
  const row=db.prepare('SELECT * FROM smtp_config').get();
  for(const value of [settings.username,settings.password]){
    assert(!Buffer.from(row.secret).includes(value));
    assert(!row.settings.includes(value));
    assert(!JSON.stringify(start().status()).includes(value));
  }
  const update={...settings,username:'',password:'',senderName:'Updated'};
  assert.throws(()=>smtp.save({...update,host:'other.example.invalid'}));
  assert.equal(smtp.save(update).ready,false);
  env.CRM_SMTP_KEY=randomBytes(32).toString('base64');
  assert.match(start().status().connection,/unlock/);
  await assert.rejects(start().send(message));
});
test('allowlist, TLS modes, DNS pinning and redacted connection failures',async t=>{
  const {smtp,options,mock}=fixture(t);
  for(const patch of [{host:'localhost'},{host:'unapproved.example.invalid'},{port:25},{port:465},{encryption:'none'},
    {sender:'a@example.invalid,b@example.invalid'},{senderName:'bad\r\nBCC: other'}])
    assert.throws(()=>smtp.save({...settings,...patch}));
  smtp.save(settings);
  for(const ip of ['127.0.0.1','169.254.169.254','10.1.2.3','::1']){
    mock.ip=ip;await assert.rejects(smtp.verify());
  }
  assert.equal(options.length,0);
  mock.ip='8.8.8.8';
  await smtp.verify();
  assert.equal(options[0].host,mock.ip);
  assert.equal(options[0].tls.servername,settings.host);
  assert.equal(options[0].requireTLS,true);
  assert.equal(options[0].forceAuth,true);
  assert.equal(options[0].secure,false);
  assert.equal(options[0].tls.rejectUnauthorized,true);
  smtp.save({...settings,replace:true,port:465,encryption:'TLS'});
  mock.verify=async()=>{throw Error(settings.password)};
  await assert.rejects(smtp.verify(),e=>!e.message.includes(settings.password));
  assert.equal(options[1].secure,true);
  assert.equal(smtp.status().ready,false);
});
test('only a verified, enabled and explicitly confirmed owner test can unlock automated delivery',async t=>{
  const {smtp,ownerTest,env,calls,db}=fixture(t);
  smtp.save(settings);
  await assert.rejects(ownerTest());
  await smtp.verify();
  await assert.rejects(smtp.send(message));
  await assert.rejects(smtp.ownerTest({confirmation:'no',requestId:randomUUID()}));
  env.CRM_SMTP_TEST='0';await assert.rejects(ownerTest());
  env.CRM_SMTP_TEST='1';env.CRM_SMTP_ENABLED='0';
  await ownerTest();
  assert.equal(calls.length,1);
  assert.equal(calls[0].to.address,env.CRM_SMTP_OWNER);
  assert.equal(calls[0].from.address,settings.sender);
  assert.equal(calls[0].replyTo,settings.replyTo);
  await assert.rejects(smtp.send(message));
  env.CRM_SMTP_ENABLED='1';
  await assert.rejects(smtp.send({...message,expectedRecipient:'other@example.invalid'}));
  await assert.rejects(smtp.send({...message,category:'marketing'}));
  db.exec("INSERT INTO marketing_permissions VALUES('person',1,1,'opt-in')");
  setPreferences(db,'person',{global:false,email:true,sms:false});
  await assert.rejects(smtp.send(message));
  setPreferences(db,'person',{global:false,email:false,sms:false});
  await assert.rejects(smtp.send({...message,category:'marketing'}),/unsubscribe/);
  env.CRM_URL='https://crm.example.com';env.CRM_UNSUBSCRIBE_VERIFIED='1';
  await smtp.send({...message,category:'marketing'});
  assert.equal(calls.length,2);
});
test('retry explicit rejection, hold ambiguous outcomes and pre-cutover reservations, deduplicate accepted jobs',async t=>{
  const {smtp,activate,mock,calls,start,db}=fixture(t);
  await activate();
  mock.error=Object.assign(Error(settings.password),{responseCode:451});
  await assert.rejects(smtp.send(message),/submission failed/);
  mock.error=null;
  await start().send(message);
  await start().send(message);
  assert.equal(calls.length,3);
  mock.error=Object.assign(Error('timeout'),{command:'CONN',code:'ETIMEDOUT'});
  const next={...message,requestId:'next'};
  await assert.rejects(smtp.send(next));
  await assert.rejects(start().send(next),/review/);
  db.exec("INSERT INTO gmail_delivery VALUES('old')");
  await assert.rejects(smtp.send({...message,requestId:'old'}),/reconciliation/);
  assert.equal(calls.length,4);
});
test('Postmark requires authentication and known correlation, ignores tests and deduplicates evidence',async t=>{
  const {smtp,activate,env,calls,db}=fixture(t);
  await activate();
  await smtp.send({...message,sendId:'billing-key'});
  const secret=env.CRM_POSTMARK_WEBHOOK_SECRET;
  const auth='Basic '+Buffer.from('fenn:'+secret).toString('base64');
  const event=(index,RecordType='Delivery')=>({RecordType,Metadata:{fenn:calls[index].headers['X-PM-Metadata-fenn']}});
  assert.throws(()=>postmarkEvent(db,'',event(1),secret));
  postmarkEvent(db,auth,event(0),secret);
  postmarkEvent(db,auth,{RecordType:'Delivery',Metadata:{fenn:'unknown'}},secret);
  assert.equal(db.prepare('SELECT count(*) n FROM smtp_outcomes').get().n,0);
  for(const kind of ['Delivery','Open','Open','Click'])postmarkEvent(db,auth,event(1,kind),secret);
  const rows=db.prepare('SELECT * FROM smtp_outcomes').all();
  assert.equal(rows.length,1);
  assert.deepEqual({...rows[0]},{send_id:'billing-key',delivered:1,opened:1,clicked:1,bounced:null,complaints:null,unsubscribed:null});
});
test('authentication failure stops further automated attempts and hides provider details',async t=>{
  const {smtp,activate,mock,calls}=fixture(t);
  await activate();
  mock.error=Object.assign(Error(settings.password),{code:'EAUTH',responseCode:535});
  await assert.rejects(smtp.send(message),e=>!e.message.includes(settings.password));
  assert.equal(smtp.status().ready,false);
  assert.match(smtp.status().connection,/authentication/);
  await assert.rejects(smtp.send(message),/blocked/);
  assert.equal(calls.length,2);
});
import {unsubscribe} from './marketing-unsubscribe.mjs';
import {Readable} from 'node:stream';
test('marketing unsubscribe is scanner safe, durable and address scoped',async t=>{
  const {smtp,activate,calls,env,db,start}=fixture(t);
  await activate();
  env.CRM_URL='https://crm.example.com';
  env.CRM_UNSUBSCRIBE_VERIFIED='1';
  db.exec("INSERT INTO marketing_permissions VALUES('person',1,1,'opt-in')");
  await smtp.send({...message,category:'marketing'});
  const mail=calls.at(-1),url=new URL(mail.headers['List-Unsubscribe'].slice(1,-1));
  assert.equal(mail.headers['List-Unsubscribe-Post'],'List-Unsubscribe=One-Click');
  assert.ok(mail.text.includes(url.href));
  assert.ok(!url.href.includes('person'));
  const post=async(method,link=url,body='List-Unsubscribe=One-Click')=>{
    const req=Object.assign(Readable.from([Buffer.from(body)]),{method,headers:{'content-type':'application/x-www-form-urlencoded'}});
    let status;
    await unsubscribe(db,link,req,{writeHead(n){status=n},end(){}});
    return status;
  };
  assert.equal(await post('GET'),200);
  assert.equal(await post('POST',url,'invalid'),400);
  assert.equal(await post('POST',new URL('https://crm.example.com/unsubscribe?t='+'0'.repeat(64))),400);
  assert.equal(db.prepare('SELECT permitted FROM marketing_permissions').get().permitted,1);
  assert.equal(await post('POST'),200);
  assert.equal(await post('POST'),200);
  assert.equal(db.prepare('SELECT permitted FROM marketing_permissions').get().permitted,0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM marketing_email_suppressions').get().n,1);
  await assert.rejects(start().send({...message,requestId:'later',category:'marketing'}),/policy/);
  await smtp.send({...message,requestId:'service'});
  assert.ok(!calls.at(-1).headers['List-Unsubscribe']);
});

test('older links require explicit entry, preserve DND and avoid disclosing membership',async t=>{
 const {db,calls}=fixture(t);
 db.exec("INSERT INTO contacts VALUES('second','PERSON@example.invalid',null,'');INSERT INTO marketing_permissions VALUES('person',1,1,'yes'),('second',1,1,'yes'),('owner',1,1,'yes')");
 setPreferences(db,'person',{email:true,sms:true,global:false});
 const url=new URL('https://crm.example.com/unsubscribe');
 const run=async(method,body='',origin=url.origin,link=url)=>{
   const req=Object.assign(Readable.from([Buffer.from(body)]),{method,headers:{origin,'content-type':'application/x-www-form-urlencoded'}});
   let status,html;
   await unsubscribe(db,link,req,{writeHead(n){status=n},end(v){html=v}});
   return {status,html};
 };
 const body='address=Person%40example.invalid';
 assert.match((await run('GET','',url.origin,new URL(url+'?email=ignored'))).html,/Email address/);
 assert.equal((await run('POST',body,'https://external.invalid')).status,403);
 for(const v of ['address=bad',body+'&'+body,body+'&other=1','address=first%40example.invalid%0Asecond%40example.invalid'])assert.equal((await run('POST',v)).status,400);
 assert.equal((await run('POST',body+'x'.repeat(4096))).status,413);
 assert.equal(db.prepare('select count(*) n from marketing_email_suppressions').get().n,0);
 const a=await run('POST',body);
 assert.equal(a.status,200);
 assert.deepEqual(a,await run('POST',body));
 assert.deepEqual(a,await run('POST','address=unknown%40example.invalid'));
 assert.doesNotMatch(a.html,/example.invalid/);
 assert.equal(db.prepare('select count(*) n from marketing_email_suppressions').get().n,2);
 assert.deepEqual(db.prepare('select contact_id from marketing_permissions where permitted=1').all().map(x=>x.contact_id),['owner']);
 assert.equal(db.prepare('select email_dnd+sms_dnd n from contact_preferences').get().n,2);
 assert.equal(calls.length,0);
});

test('link cannot withdraw permission from a replacement address or handle ambiguous tokens',async t=>{
 const {db,smtp,activate,env,calls}=fixture(t);
 await activate();
 env.CRM_URL='https://crm.example.com';env.CRM_UNSUBSCRIBE_VERIFIED='1';
 db.exec("INSERT INTO marketing_permissions VALUES('person',1,1,'yes')");
 await smtp.send({...message,category:'marketing'});
 const link=new URL(calls.at(-1).headers['List-Unsubscribe'].slice(1,-1));
 db.exec("UPDATE contacts SET email='changed@example.invalid' WHERE id='person';INSERT INTO marketing_permissions VALUES('person',1,2,'new')");
 const post=async url=>{
   const form=new FormData();form.set('List-Unsubscribe','One-Click');
   const response=new Response(form);
   const req=Object.assign(Readable.from([Buffer.from(await response.arrayBuffer())]),{method:'POST',headers:{'content-type':response.headers.get('content-type')}});
   let status;
   await unsubscribe(db,url,req,{writeHead(n){status=n},end(){}});
   return status;
 };
 assert.equal(await post(new URL(link+'&t=again')),400);
 assert.equal(await post(link),200);
 assert.equal(db.prepare('select permitted from marketing_permissions').get().permitted,1);
 assert.equal(db.prepare('select count(*) n from marketing_email_suppressions').get().n,1);
});

import {applyFeedback,feedbackAuthorised} from './marketing-unsubscribe.mjs';
import {communicationAllowed} from './communication-policy.mjs';
test('provider authentication, permanent bounces, spam and opt-outs are scoped and idempotent',t=>{
 const {db,calls}=fixture(t);
 const key=randomBytes(32).toString('hex');
 assert.ok(feedbackAuthorised('Bearer '+key,key));
 for(const h of [undefined,'Bearer nope','Basic '+key])assert.equal(feedbackAuthorised(h,key),false);
 assert.equal(feedbackAuthorised('Bearer short','short'),false);
 const event={event:'hard_bounce',email:'PERSON@example.invalid','message-id':'synthetic-id'};
 db.exec("INSERT INTO marketing_permissions VALUES('person',1,1,'yes')");
 assert.equal(applyFeedback(db,[event,{}]),false);
 assert.equal(applyFeedback(db,{...event,event:'soft_bounce'}),true);
 assert.ok(communicationAllowed(db,'person','email','marketing'));
 assert.equal(applyFeedback(db,{...event,event:'unsubscribed'}),true);
 assert.equal(communicationAllowed(db,'person','email','marketing'),false);
 assert.ok(communicationAllowed(db,'person','email'));
 assert.equal(applyFeedback(db,[event,event]),true);
 assert.equal(communicationAllowed(db,'person','email'),false);
 assert.equal(db.prepare('SELECT count(*) AS n FROM email_feedback').get().n,2);
 assert.ok(communicationAllowed(db,'owner','email'));
 db.exec("UPDATE contacts SET email='another@example.invalid' WHERE id='person';UPDATE contacts SET email='person@example.invalid' WHERE id='owner'");
 assert.ok(communicationAllowed(db,'person','email'));
 assert.equal(communicationAllowed(db,'owner','email'),false);
 assert.ok(applyFeedback(db,{...event,event:'spam',email:'another@example.invalid'}));
 assert.equal(communicationAllowed(db,'person','email'),false);
 assert.equal(calls.length,0);
 assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM email_feedback').all()),/example.invalid|synthetic-id/);
});
