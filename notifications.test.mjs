import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore,atomic } from './store.mjs';
import { bookingPreferences,rememberPreferences,matchesPreferences,enqueueConfirmed,runNotifications,notificationSummary } from './notifications.mjs';

const now=Date.UTC(2027,0,1,9);
function setup(t,{phone='',optIn=0,starts=now+172800000,state='confirmed'}={}) {
  const path=mkdtempSync(join(tmpdir(),'crm-notification-test-'));
  const db=openStore(path);
  t.after(()=>{db.close();rmSync(path,{recursive:true,force:true});});
  const c=randomUUID(),id=randomUUID();
  db.prepare("INSERT INTO contacts VALUES (?,NULL,?,?,?,'[]',NULL)").run(c,'Test','test@example.invalid','');
  db.prepare("INSERT INTO bookings VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run(id,c,'Test','test@example.invalid','',starts,starts+1800000,starts,starts+1800000,state,'test-calendar',now);
  const b=db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  rememberPreferences(db,id,{phone,optIn});
  return {db,b};
}
test('phone validates and SMS requires explicit opt in',()=>{
  assert.deepEqual(bookingPreferences({phone:'07700 900123',smsOptIn:'yes'}),{phone:'+447700900123',optIn:1});
  assert.throws(()=>bookingPreferences({phone:'bad',smsOptIn:true}));
  assert.throws(()=>bookingPreferences({smsOptIn:true}));
  assert.equal(bookingPreferences({phone:'+447700900123'}).optIn,0);
});
test('confirmed booking schedules confirmation and reminders exactly once; SMS only if opted in',t=>{
  const {db,b}=setup(t,{phone:'+447700900123',optIn:1});
  atomic(db,()=>enqueueConfirmed(db,b,now));
  atomic(db,()=>enqueueConfirmed(db,b,now));
  assert.equal(db.prepare('SELECT count(*) n FROM notification_jobs').get().n,8);
  assert.equal(db.prepare('SELECT count(*) n FROM activity_events').get().n,1);
  assert.equal(db.prepare("SELECT due_at FROM notification_jobs WHERE kind='24h' LIMIT 1").get().due_at,b.starts-86400000);
  assert.equal(matchesPreferences(db,b.id,{phone:'+447700900123',optIn:1}),true);
  assert.equal(matchesPreferences(db,b.id,{phone:'+447700900124',optIn:1}),false);
});
test('past reminders and unconfirmed bookings produce no unsafe sends',t=>{
  const {db,b}=setup(t,{starts:now+1800000});
  enqueueConfirmed(db,{...b,state:'pending'},now);
  assert.equal(db.prepare('SELECT count(*) n FROM notification_jobs').get().n,0);
  enqueueConfirmed(db,b,now);
  assert.equal(db.prepare('SELECT count(*) n FROM notification_jobs').get().n,2);
  assert.equal(db.prepare("SELECT count(*) n FROM notification_jobs WHERE channel='sms'").get().n,0);
});
test('disabled channels send nothing, enabled mock sends once',async t=>{
  const {db,b}=setup(t,{phone:'+447700900123',optIn:1});
  enqueueConfirmed(db,b,now);
  await runNotifications(db,{clock:()=>now});
  let emails=0,sms=0;
  const options={clock:()=>now,email:{send:async input=>{assert.ok(input.requestId);emails++;}},sms:async input=>{assert.equal(input.phone,'+447700900123');sms++;return {messageId:'fake-id'};}};
  await runNotifications(db,options);await runNotifications(db,options);
  assert.equal(emails,1);assert.equal(sms,1);
  assert.equal(notificationSummary(db).filter(x=>x.state==='sent').reduce((n,r)=>n+r.count,0),2);
});
test('cancelled or rescheduled bookings suppress stale notifications',async t=>{
  const {db,b}=setup(t);enqueueConfirmed(db,b,now);
  db.prepare("UPDATE bookings SET state='released' WHERE id=?").run(b.id);
  await runNotifications(db,{clock:()=>now,email:{send:async()=>assert.fail('cancelled send')}});
  assert.equal(db.prepare("SELECT count(*) n FROM notification_jobs WHERE state='cancelled'").get().n,4);
});
test('email retries same request id; ambiguous SMS is never automatically retried',async t=>{
  const {db,b}=setup(t,{phone:'+447700900123',optIn:1});enqueueConfirmed(db,b,now);
  let clock=now,ids=[],sms=0;
  const options={clock:()=>clock,email:{send:async x=>{ids.push(x.requestId);if(ids.length===1)throw Error('ambiguous');}},sms:async()=>{sms++;throw Error('ambiguous');}};
  await runNotifications(db,options);clock+=60000;await runNotifications(db,options);
  assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);assert.equal(sms,1);
  assert.equal(db.prepare("SELECT state FROM notification_jobs WHERE channel='sms' AND kind='confirmation'").get().state,'uncertain');
});

test('calendar cancellation prevents external delivery',async t=>{
  const {db,b}=setup(t);
  enqueueConfirmed(db,b,now);
  let sent=0;
  await runNotifications(db,{clock:()=>now,email:{send:async()=>{sent++;}},verifyBooking:async()=>false});
  assert.equal(sent,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM notification_jobs WHERE state='cancelled' AND error_code='calendar-event-changed'").get().n,1);
});
test('temporary calendar error defers send until verified',async t=>{
  const {db,b}=setup(t);
  enqueueConfirmed(db,b,now);
  let sent=0;
  await runNotifications(db,{clock:()=>now,email:{send:async()=>{sent++;}},verifyBooking:async()=>{throw Error('offline');}});
  assert.equal(sent,0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM notification_jobs WHERE state='pending' AND error_code='calendar-verification-unavailable'").get().n,1);
  await runNotifications(db,{clock:()=>now+61000,email:{send:async()=>{sent++;return {};}},verifyBooking:async()=>true});
  assert.equal(sent,1);
});
