import {marketingLink,migrateUnsubscribe} from './marketing-unsubscribe.mjs';
import {atomic} from './store.mjs';
import {auditMailbox,recipients} from './outbound-policy.mjs';
import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import nodemailer from 'nodemailer';
import {communicationAllowed} from './communication-policy.mjs';

const normalize=value=>typeof value==='string'?value.trim().toLowerCase():'';
const address=value=>value.length<=254 && /^[a-z0-9_+%'-]+(?:\.[a-z0-9_+%'-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
const clean=(s,max)=>typeof s==='string' && s.trim() && s.length<=max && !/[\x00-\x1f\x7f]/.test(s);
const digest=s=>createHash('sha256').update(s).digest();
export class SmtpError extends Error {}
function fail(message){throw new SmtpError(message)}

function seal(credentials,key,settings){
  const iv=randomBytes(12), cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(settings));
  return Buffer.concat([iv,cipher.update(JSON.stringify(credentials)),cipher.final(),cipher.getAuthTag()]);
}
function unlock(row,key){
  try{
    const data=Buffer.from(row.secret);
    const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
    decipher.setAAD(Buffer.from(row.settings));
    decipher.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]));
  }catch{fail('Cannot unlock SMTP credentials. Check the server key.')}
}

export function smtpService(db,{env=process.env,demo=false,inbox,resolve=lookup,createTransport=nodemailer.createTransport}={}){
  db.exec(`CREATE TABLE IF NOT EXISTS smtp_config(
    id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT UNIQUE, settings TEXT, secret BLOB,
    verified INTEGER DEFAULT 0, tested INTEGER DEFAULT 0, status TEXT);
    CREATE TABLE IF NOT EXISTS smtp_delivery(
    request_id TEXT PRIMARY KEY, fingerprint TEXT, token TEXT UNIQUE, send_id TEXT,
    state TEXT, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS smtp_outcomes(
    send_id TEXT PRIMARY KEY, delivered INTEGER,bounced INTEGER,unsubscribed INTEGER,
    complaints INTEGER,opened INTEGER,clicked INTEGER);`);
  db.exec(`CREATE TABLE IF NOT EXISTS smtp_evidence(revision TEXT PRIMARY KEY,verified_at INTEGER,tested_at INTEGER);
    CREATE TABLE IF NOT EXISTS smtp_history(token TEXT PRIMARY KEY,conversation_id TEXT,message_id TEXT,recipient TEXT,sender TEXT)`);
  const key=Buffer.from(env.CRM_SMTP_KEY||'','base64');
  const owner=normalize(env.CRM_SMTP_OWNER);
  const hosts=(env.CRM_SMTP_HOSTS||'').split(',').map(normalize).filter(Boolean);
  const current=()=>db.prepare('SELECT * FROM smtp_config').get();
  const allowed=host=>hosts.includes(host)&&host.length<=253&&/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(host);
  function status(){
    const row=current(), settings=row?JSON.parse(row.settings):{};
    let error='';
    if(key.length!==32)error='Configure the SMTP encryption key on the server.';
    else if(!hosts.length)error='Configure approved SMTP hosts on the server.';
    else if(!row)error='SMTP is not configured.';
    else if(!allowed(settings.host))error='SMTP host is no longer approved.';
    else if(demo)error='SMTP network access disabled in demo mode.';
    else {
      try{unlock(row,key)}catch(e){error=e.message}
      if(!error&&!row.verified)error=row.status;
    }
    const testEnabled=!error&&env.CRM_SMTP_TEST==='1'&&address(owner);
    const mailbox=normalize(inbox?.());
    const routeOK=!inbox||!!mailbox&&(settings.replyTo===mailbox||
      env.CRM_SMTP_VERIFIED_ROUTE===settings.replyTo+'->'+mailbox);
    const routeWarning=!row||routeOK?'':'Replies go to the SMTP Reply-To address and may not appear in Gmail.';
    const ready=!error&&!!row.tested&&env.CRM_SMTP_ENABLED==='1';
    const evidence=row&&db.prepare('SELECT * FROM smtp_evidence WHERE revision=?').get(row.revision);
    const provider=settings.host==='smtp-relay.brevo.com'?'Brevo':settings.host;
    const loginMask=row?'••••••••':'';
    const verified=!!row?.verified&&!error;
    const manualReady=verified&&!!row.tested&&(ready||env.CRM_SMTP_MANUAL==='1');
    return {...settings,mailbox,provider,loginMask,manualReady,verified,routeWarning,defaultMethod:'smtp',bcc:auditMailbox,
      verifiedAt:evidence?.verified_at,testedAt:evidence?.tested_at,stored:!!row,testEnabled,ready,connection:error||row.status,
      delivery:ready?'SMTP enabled. Individual delivery controls still apply.':
        'Automated email blocked. '+(error||(!row.tested?'Complete an approved owner test.':'Server activation required.'))};
  }
  function save(input){
    if(key.length!==32)fail('Configure a 32-byte SMTP encryption key on the server.');
    const host=normalize(input.host), {port,encryption,senderName}=input;
    const sender=normalize(input.sender),replyTo=normalize(input.replyTo);
    if(!allowed(host))fail('Choose a server-approved SMTP hostname.');
    if(!(encryption==='TLS'&&port===465 || encryption==='STARTTLS'&&[587,2525].includes(port)))
      fail('Use TLS on 465 or required STARTTLS on 587 or 2525.');
    if(!clean(senderName,100)||!address(sender)||!address(replyTo))fail('Check sender name, sender address and reply-to.');
    if(current()&&!input.replace&&(input.username||input.password))fail('Confirm credential replacement first.');
    if(input.replace&&(!input.username||!input.password))fail('Enter both replacement credentials.');
    let {username,password}=input;
    const row=current();
    if(!username&&!password&&row&&['host','port','encryption'].every(k=>JSON.parse(row.settings)[k]===input[k]))
      ({username,password}=unlock(row,key));
    if(!clean(username,512)||!clean(password,2048))fail('Enter both credentials when setting or changing the SMTP connection.');
    const settings=JSON.stringify({host,port,encryption,senderName,sender,replyTo});
    if(row?.settings===settings&&!input.replace)return status();
    db.prepare("INSERT OR REPLACE INTO smtp_config(id,revision,settings,secret,status) VALUES(1,?,?,?,'Saved. Test the connection.')")
      .run(randomUUID(),settings,seal({username,password},key,settings));
    return status();
  }
  function record(row,message,verified=row.verified,tested=row.tested){
    if(!db.prepare('UPDATE smtp_config SET status=?,verified=?,tested=? WHERE revision=?')
      .run(message,verified,tested,row.revision).changes)fail('SMTP settings changed. Refresh and try again.');
  }
  async function transport(row){
    const {host,port,encryption}=JSON.parse(row.settings);
    const {username,password}=unlock(row,key);
    if(demo||!allowed(host))fail('SMTP destination disabled.');
    // Pin a validated address for the socket. Retain the hostname for certificate checks.
    const records=await resolve(host,{all:true,family:4});
    if(!records.length||records.some(r=>!ipaddr.IPv4.isValid(r.address)||ipaddr.parse(r.address).range()!=='unicast'))
      fail('SMTP requires a public IPv4 destination.');
    if(current()?.revision!==row.revision)fail('SMTP settings changed.');
    return createTransport({host:records[0].address,servername:host,port,secure:encryption==='TLS',requireTLS:true,forceAuth:true,
      tls:{servername:host,minVersion:'TLSv1.2',rejectUnauthorized:true},auth:{user:username,pass:password},
      connectionTimeout:10000,greetingTimeout:10000,socketTimeout:30000,
      logger:false,debug:false,disableFileAccess:true,disableUrlAccess:true});
  }
  async function verify(){
    const row=current();
    if(!row)fail('Save SMTP settings first.');
    try{await (await transport(row)).verify()}
    catch{
      record(row,'SMTP connection failed. Check host, TLS and credentials.',0,0);
      fail(status().connection);
    }
    record(row,'Connection verified.',1);
    db.prepare('INSERT INTO smtp_evidence(revision,verified_at) VALUES(?,?) ON CONFLICT(revision) DO UPDATE SET verified_at=excluded.verified_at').run(row.revision,Date.now());
    return status();
  }
  migrateUnsubscribe(db);
  async function send({requestId,contactId,expectedRecipient,expectedMailbox,category='transactional',subject,body,sendId=requestId,conversationId="",original},test=false,manual=false){
    const row=current(), config=status(), to=normalize(expectedRecipient);
    if(!(test?config.testEnabled&&to===owner:manual?config.manualReady:config.ready))fail('SMTP blocked. Check Developer Settings → Email.');
    if(!address(to)||normalize(expectedMailbox)!==config.sender||!clean(subject,998)||!clean(requestId,256))
      fail('Invalid SMTP message or sender mismatch.');
    const fingerprint=digest(JSON.stringify([contactId,to,config.sender,subject,body,...(manual?[conversationId,original?.internetId]:[])])).toString('hex');
    const prior=db.prepare('SELECT * FROM smtp_delivery WHERE request_id=?').get(requestId);
    if(prior){
      if(prior.state==='accepted'&&prior.fingerprint===fingerprint)return {accepted:true,conversationId:db.prepare('SELECT conversation_id FROM smtp_history WHERE token=?').get(prior.token)?.conversation_id};
      fail('SMTP reservation requires review before retry.');
    }
    // Never replay a pre-cutover Gmail reservation on a different provider.
    if(db.prepare('SELECT 1 FROM gmail_delivery WHERE request_id=?').get(requestId))fail('Legacy delivery requires reconciliation.');
    let client;
    try{client=await transport(row)}catch{
      record(row,'SMTP unavailable. Check DNS and approved destination.');
      fail('SMTP unavailable.');
    }
    const latest=status();
    if(current()?.revision!==row.revision)fail('Reservation or sender changed.');
    if(!(test?latest.testEnabled:manual?latest.manualReady:latest.ready))fail('SMTP disabled during delivery.');
    if(!communicationAllowed(db,contactId,'email',category,to))fail('Communication policy blocks delivery.');
    if(conversationId&&!db.prepare('SELECT 1 FROM conversations WHERE id=? AND contact_id=?').get(conversationId,contactId))fail('Conversation mismatch.');
    const optout=category==='marketing'?marketingLink(db,env,to):null;
    const token=randomUUID();
    const messageId='<'+token+'@'+config.sender.split('@')[1]+'>';
    const {bcc}=recipients(to), envelope={from:config.sender,to:[to,...bcc]};
    atomic(db,()=>{
      if(db.prepare('SELECT 1 FROM gmail_delivery WHERE request_id=?').get(requestId))fail('Legacy delivery requires reconciliation.');
      const reservation=db.prepare("INSERT OR IGNORE INTO smtp_delivery VALUES(?,?,?,?,'reserved',?)")
        .run(requestId,fingerprint,token,test?null:sendId,Date.now());
      if(!reservation.changes)fail('SMTP reservation requires review before retry.');
    });
    let result;
    try{
      result=await client.sendMail({from:{name:config.senderName,address:config.sender},to:{address:to},replyTo:config.replyTo,
        subject,text:optout?body+"\n\nUnsubscribe from marketing emails: "+optout:body,messageId,envelope,inReplyTo:original?.internetId,
        references:original?[...new Set([...original.references,original.internetId])].slice(-12):undefined,
        headers:{...(optout?{'List-Unsubscribe':'<'+optout+'>','List-Unsubscribe-Post':'List-Unsubscribe=One-Click'}:{}),'X-Fenn-Outbound':'1',...(env.CRM_POSTMARK_WEBHOOK_SECRET?{'X-PM-Metadata-fenn':token}:{})}});
      if(!envelope.to.every(address=>result.accepted?.map(normalize).includes(address)))throw Error();
    }catch(e){
      // A lost final DATA response is ambiguous. Only release known non-submissions.
      const rejected=e.responseCode>=400&&e.responseCode<600||['EAUTH','EDNS','ETLS'].includes(e.code)||e.code==='ECONNREFUSED';
      if(rejected)db.prepare('DELETE FROM smtp_delivery WHERE token=?').run(token);
      else db.prepare("UPDATE smtp_delivery SET state='uncertain' WHERE token=?").run(token);
      if(['EAUTH','ETLS'].includes(e.code))record(row,'Check SMTP authentication and TLS. Verify again before sending.',0,0);
      else record(row,rejected?'SMTP rejected submission. Check connection and sender.':'SMTP acceptance unknown. Review before retry.');
      fail('SMTP submission failed or unconfirmed.');
    }
    return atomic(db,()=>{
      db.prepare("UPDATE smtp_delivery SET state='accepted' WHERE token=?").run(token);
      if(test)db.prepare('INSERT INTO smtp_evidence(revision,tested_at) VALUES(?,?) ON CONFLICT(revision) DO UPDATE SET tested_at=excluded.tested_at').run(row.revision,Date.now());
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations'").get()){
        conversationId ||= 'smtp-'+token;
        const id='smtp-mail-'+token;
        db.prepare('INSERT OR IGNORE INTO conversations(id,contact_id) VALUES(?,?)').run(conversationId,contactId);
        db.prepare(`INSERT INTO conversation_messages(id,conversation_id,sent_at,channel,direction,status,subject,body,content_type,attachments)
          VALUES(?,?,?,'TYPE_EMAIL','outbound','sent',?,?,'text/plain','[]')`).run(id,conversationId,Date.now(),subject,body);
        db.prepare('INSERT INTO conversation_email_links(message_id,internet_id) VALUES(?,?)').run(id,messageId);
        db.prepare('INSERT INTO smtp_history VALUES(?,?,?,?,?)').run(token,conversationId,id,to,config.sender);
      }
      // An in-flight success must not re-enable a connection blocked by another worker.
      db.prepare(`UPDATE smtp_config SET status='Last submission accepted by SMTP.',
        tested=max(tested,?) WHERE revision=? AND verified=1`).run(Number(test),row.revision);
      return {accepted:true,conversationId};
    });
  }
  async function ownerTest({confirmation,requestId}){
    if(!status().testEnabled||confirmation!=='SEND TEST'||typeof requestId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId))fail('Owner test unavailable or unconfirmed.');
    const matches=db.prepare('SELECT id FROM contacts WHERE lower(trim(email))=?').all(owner);
    if(matches.length!==1)fail('The approved owner needs exactly one CRM contact.');
    await send({requestId:'owner:'+requestId,contactId:matches[0].id,expectedRecipient:owner,expectedMailbox:status().sender,
      subject:'Fenn CRM SMTP test',body:'This is the approved owner test from Fenn CRM.'},true);
    return status();
  }
  return {save,status,verify,ownerTest,
    disconnect(){db.exec('DELETE FROM smtp_config');return status()},
    manual:message=>send(message,false,true),send:message=>send(message),mailbox:()=>status().ready?status().sender:''};
}

export function postmarkEvent(db,authorization,event,secret=process.env.CRM_POSTMARK_WEBHOOK_SECRET){
  if(!secret||secret.length<32||!timingSafeEqual(digest(authorization||''),digest('Basic '+Buffer.from('fenn:'+secret).toString('base64'))))
    fail('Unauthorized');
  const fields=new Map([['Delivery','delivered'],['Bounce','bounced'],['SpamComplaint','complaints'],
    ['Open','opened'],['Click','clicked']]);
  const field=fields.get(event.RecordType);
  if(!field||typeof event.Metadata?.fenn!=='string')return;
  const row=db.prepare("SELECT send_id FROM smtp_delivery WHERE token=? AND state='accepted'").get(event.Metadata.fenn);
  if(!row?.send_id)return;
  db.prepare(`INSERT INTO smtp_outcomes(send_id,${field}) VALUES(?,1)
    ON CONFLICT(send_id) DO UPDATE SET ${field}=1`).run(row.send_id);
}
