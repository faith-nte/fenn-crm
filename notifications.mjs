import {communicationAllowed} from './communication-policy.mjs';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

export function initNotifications(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS booking_changes (
    booking_id TEXT PRIMARY KEY REFERENCES bookings(id), original INTEGER NOT NULL,
    starts INTEGER, ends INTEGER, hold_from INTEGER, hold_until INTEGER)`);
  db.exec([
    "CREATE TABLE IF NOT EXISTS booking_notification_preferences (booking_id TEXT PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE, phone TEXT NOT NULL, sms_opt_in INTEGER NOT NULL CHECK(sms_opt_in IN (0,1)))",
    "CREATE TABLE IF NOT EXISTS activity_events (event_key TEXT PRIMARY KEY, booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE, kind TEXT NOT NULL, created_at INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS notification_jobs (id TEXT PRIMARY KEY, booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE, starts INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('confirmation','24h','1h','15m')), channel TEXT NOT NULL CHECK(channel IN ('email','sms')), due_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','cancelled','expired','failed','uncertain')), attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0, error_code TEXT, provider_id TEXT, UNIQUE(booking_id,starts,kind,channel))",
    "CREATE INDEX IF NOT EXISTS notification_jobs_due ON notification_jobs(state,next_at)"
  ].join(';\n')+';');
}
export function bookingPreferences(input) {
  let phone = typeof input.phone === 'string' ? input.phone.trim().replace(/[\s()-]/g,'') : '';
  if (/^07\d{9}$/.test(phone)) phone='+44'+phone.slice(1);
  const optIn=input.smsOptIn===true||input.smsOptIn==='yes';
  if (phone && !/^\+[1-9]\d{7,14}$/.test(phone) || optIn && !phone) throw new Error('Enter a valid international phone number for SMS reminders.');
  return {phone,optIn:optIn?1:0};
}
export function rememberPreferences(db,id,prefs) {
  db.prepare('INSERT INTO booking_notification_preferences (booking_id,phone,sms_opt_in) VALUES (?,?,?)').run(id,prefs.phone,prefs.optIn);
}
export function matchesPreferences(db,id,prefs) {
  const old=db.prepare('SELECT phone,sms_opt_in FROM booking_notification_preferences WHERE booking_id=?').get(id);
  return old ? old.phone===prefs.phone && old.sms_opt_in===prefs.optIn : !prefs.phone&&!prefs.optIn;
}
export function enqueueConfirmed(db,booking,now) {
  if (booking.state!=='confirmed' || booking.calendar==='demo') return;
  const p=db.prepare('SELECT phone,sms_opt_in FROM booking_notification_preferences WHERE booking_id=?').get(booking.id);
  if (!p) return;
  db.prepare('INSERT OR IGNORE INTO activity_events VALUES (?,?,?,?)').run('booking-confirmed:'+booking.id+':'+booking.starts,booking.id,'booking-confirmed',now);
  const insert=db.prepare('INSERT OR IGNORE INTO notification_jobs(id,booking_id,starts,kind,channel,due_at,next_at) VALUES (?,?,?,?,?,?,?)');
  for (const [kind,due] of [['confirmation',now],['24h',booking.starts-86400000],['1h',booking.starts-3600000],['15m',booking.starts-900000]]) {
    if (due<now || due>=booking.starts) continue;
    insert.run(randomUUID(),booking.id,booking.starts,kind,'email',due,due);
    if (p?.sms_opt_in && p.phone) insert.run(randomUUID(),booking.id,booking.starts,kind,'sms',due,due);
  }
}
export function notificationSummary(db) {
  return db.prepare('SELECT channel,state,count(*) AS count FROM notification_jobs GROUP BY channel,state ORDER BY channel,state').all();
}
export async function runNotifications(db,{email,sms,verifyBooking,clock=Date.now,limit=10}={}) {
  let now=clock();
  db.prepare("UPDATE notification_jobs SET state='uncertain',error_code='interrupted-send' WHERE state='sending' AND channel='sms' AND lease_until<=?").run(now);
  db.prepare("UPDATE notification_jobs SET state='pending',next_at=? WHERE state='sending' AND channel='email' AND lease_until<=?").run(now,now);
  db.prepare("UPDATE notification_jobs SET state='cancelled' WHERE state='pending' AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.id=notification_jobs.booking_id AND b.state='confirmed' AND b.starts=notification_jobs.starts)").run();
  db.prepare("UPDATE notification_jobs SET state='expired' WHERE state='pending' AND (starts<=? OR due_at<?)").run(now,now-900000);
  const channels=[...(email?['email']:[]),...(sms?['sms']:[])];
  if (!channels.length) return;
  const jobs=db.prepare("SELECT * FROM notification_jobs WHERE state='pending' AND next_at<=? AND channel IN ("+channels.map(()=>'?').join(',')+") ORDER BY next_at,id LIMIT ?").all(now,...channels,limit);
  for (const j of jobs) {
    now=clock();
    const claim=db.prepare("UPDATE notification_jobs SET state='sending',attempts=attempts+1,lease_until=? WHERE id=? AND state='pending' AND starts>? AND due_at>=? AND NOT EXISTS (SELECT 1 FROM booking_changes WHERE booking_id=notification_jobs.booking_id)").run(now+180000,j.id,now,now-900000);
    if (!claim.changes) continue;
    const b=db.prepare('SELECT b.*,c.email AS contact_email,p.phone AS sms_phone,p.sms_opt_in FROM bookings b LEFT JOIN contacts c ON c.id=b.contact_id LEFT JOIN booking_notification_preferences p ON p.booking_id=b.id WHERE b.id=?').get(j.booking_id);
    const finish=(state,code=null,provider=null,next=now)=>db.prepare("UPDATE notification_jobs SET state=?,error_code=?,provider_id=?,next_at=?,lease_until=0 WHERE id=? AND state='sending'").run(state,code,provider,next,j.id);
    if (!b||b.state!=='confirmed'||b.starts!==j.starts||b.starts<=now) {finish('cancelled');continue;}
    if (j.channel==='email' && (!b.contact_id||b.contact_email?.toLowerCase()!==b.email.toLowerCase())) {finish('failed','contact-mismatch');continue;}
    if (j.channel==='sms' && (!b.sms_opt_in||!b.sms_phone)) {finish('cancelled','sms-not-opted-in');continue;}
    if (verifyBooking) {
      try {
        if (!(await verifyBooking(b))) {finish('cancelled','calendar-event-changed');continue;}
      } catch {
        finish('pending','calendar-verification-unavailable',null,clock()+60000);
        continue;
      }
      if (clock()>=b.starts || clock()-j.due_at>900000) {finish('expired');continue;}
    }
    const date=new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'Europe/London'}).format(b.starts);
    const subject=j.kind==='confirmation'?'Fenn Digital appointment confirmed':'Fenn Digital appointment reminder';
    const body=subject+'. Your appointment is on '+date+' (UK time). Please contact Fenn Digital if you need to make changes.';
    try {
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='contact_preferences'").get()&&!communicationAllowed(db,b.contact_id,j.channel,'transactional',j.channel==='email'?b.email:b.sms_phone)){finish('cancelled','communication-suppressed');continue;}
      const sent=j.channel==='email' ? await email.send({requestId:j.id,contactId:b.contact_id,expectedRecipient:b.email,expectedMailbox:email.mailbox?.(),subject,body}) : await sms({phone:b.sms_phone,message:body});
      finish('sent',null,j.channel==='sms'?sent?.messageId??null:null);
      db.prepare('INSERT OR IGNORE INTO activity_events VALUES (?,?,?,?)').run('notification-sent:'+j.id,b.id,j.channel+'-'+j.kind+'-sent',clock());
    } catch {
      // An SNS request may have succeeded even if no response arrives. Never automatically resend it.
      if (j.channel==='sms') finish('uncertain','sms-delivery-not-confirmed');
      else if (j.attempts>=2 || now+60000>=b.starts) finish('failed','email-delivery-not-confirmed');
      else finish('pending','email-retry-same-id',null,now+60000);
    }
  }
}
export function snsSms({region='eu-north-1',command='aws',spawnProcess=spawn}={}) {
  return ({phone,message})=>new Promise((resolve,reject)=>{
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) {reject(new Error('Invalid SMS destination'));return;}
    const child=spawnProcess(command,['sns','publish','--region',region,'--no-cli-pager','--output','json','--cli-input-json','file:///dev/stdin'],{stdio:['pipe','pipe','ignore'],env:{...process.env,AWS_MAX_ATTEMPTS:'1',AWS_RETRY_MODE:'standard'}});
    let output='';
    const timer=setTimeout(()=>{child.kill();reject(new Error('SNS timeout'));},30000);
    child.stdout.on('data',chunk=>{output+=chunk; if(output.length>8192)child.kill();});
    child.on('error',()=>{clearTimeout(timer);reject(new Error('SNS unavailable'));});
    child.on('close',code=>{clearTimeout(timer);try{const data=JSON.parse(output);if(code!==0||!data.MessageId)throw Error();resolve({messageId:data.MessageId});}catch{reject(new Error('SNS not confirmed'));}});
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({PhoneNumber:phone,Message:message,MessageAttributes:{'AWS.SNS.SMS.SMSType':{DataType:'String',StringValue:'Transactional'}}}));
  });
}
