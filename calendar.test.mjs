import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bookingService, bookingDays, BookingError } from './calendar.mjs';
import { defaultSchedule, importContacts, openStore } from './store.mjs';

const schedule = { ...defaultSchedule, start:'09:00', end:'12:00', before:0, after:0, notice:0 };
const connection = { target:'appointments', conflicts:['personal'] };
const monday = '2027-03-29';
const at = (time) => monday + 'T' + time + ':00.000Z';
const request = (time = '08:00') => ({ id:randomUUID(), name:'Test contact', email:'test@example.invalid', start:at(time) });

function database(t) {
  const folder = mkdtempSync(join(tmpdir(), 'fenn-crm-test-'));
  const db = openStore(folder);
  t.after(() => { db.close(); rmSync(folder,{ recursive:true, force:true }); });
  return db;
}

test('re-import uses the original HighLevel ID and preserves prior notes', (t) => {
  const db = database(t);
  const sample = { id:'contact-source', firstName:'Ada', email:'CONTACT@EXAMPLE.INVALID', notes:[{ body:'Test' }] };
  assert.deepEqual(importContacts(db,[sample]),{ total:1, added:1, updated:0 });
  const original = db.prepare('SELECT * FROM contacts').get();
  assert.deepEqual(importContacts(db,{ contacts:[{ id:sample.id, firstName:'Ada', email:'contact@example.invalid' }] }),
    { total:1, added:0, updated:1 });
  const current = db.prepare('SELECT * FROM contacts').get();
  assert.equal(current.id,original.id);
  assert.equal(JSON.parse(current.archive).notes[0].body,'Test');
});

test('London daylight saving and selected Google conflict calendars affect slots', async (t) => {
  const db = database(t);
  const clock = () => Date.parse(monday + 'T07:00:00Z');
  const google = { busy:async (choice) => {
    assert.deepEqual(choice,connection);
    return [{ start:Date.parse(at('08:30')), end:Date.parse(at('09:00')) }];
  } };
  const available = await bookingService(db,google,{clock}).availability(monday,schedule,connection);
  assert.equal(available[0].start,at('08:00'));
  assert(!available.some((slot) => slot.start === at('08:30')));
  assert.equal(bookingDays(schedule,clock()).length,60);
});

test('concurrent submissions reserve one slot and a retry returns the same event', async (t) => {
  const db = database(t);
  let insertions = 0;
  const google = {
    busy:async () => [],
    insertEvent:async (target,event) => {
      assert.equal(target,connection.target);
      assert.equal(event.attendees[0].email,'test@example.invalid');
      insertions++;
    },
  };
  const service = bookingService(db,google,{ clock:() => Date.parse(monday + 'T07:00:00Z') });
  const booking = request();
  const [first,second] = await Promise.allSettled([service.book(booking,schedule,connection), service.book(request(),schedule,connection)]);
  assert.equal(first.value.state,'confirmed');
  assert.equal(second.reason.status,409);
  assert.deepEqual(await service.book(booking,schedule,connection),first.value);
  assert.equal(insertions,1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM contacts').get().count,1);
});

test('booking rechecks Google before creating the event and releases a slot that becomes busy', async (t) => {
  const db = database(t);
  const busy = [{ start:Date.parse(at('08:00')), end:Date.parse(at('08:30')) }];
  const google = { busy:async () => busy, insertEvent:async () => assert.fail('Busy slot must not create an event') };
  const service = bookingService(db,google,{clock:() => Date.parse(monday + 'T07:00:00Z')});
  await assert.rejects(service.book(request(),schedule,connection), (error) => error instanceof BookingError && error.status === 409);
  assert.equal(db.prepare('SELECT state FROM bookings').get().state,'released');
});

test('retries reconcile a Google event already created after an interrupted request', async (t) => {
  const db = database(t);
  const booking = request();
  let saved;
  const google = {
    busy:async () => [],
    insertEvent:async (_,event) => { saved = event; throw new BookingError(503,'Interrupted'); },
    getEvent:async (_,id) => saved?.id === id ? saved : null,
  };
  const service = bookingService(db,google,{ clock:() => Date.parse(monday + 'T07:00:00Z') });
  await assert.rejects(service.book(booking,schedule,connection), { status:503 });
  assert.equal((await service.book(booking,schedule,connection)).state,'confirmed');
});

test('Meet pending blocks confirmation, move survives interrupted response and cancellation clears jobs',async t=>{
  const db=database(t), input=request(), options={clock:()=>Date.parse(monday+'T07:00:00Z'),managementKey:randomUUID(),origin:'https://example.invalid'};
  let saved, writes=0, busy=false;
  const provider={
    busy:async()=>busy?[{start:Date.parse(at('09:00')),end:Date.parse(at('09:30'))}]:[],
    insertEvent:async(_,event)=>{
      assert.equal(event.conferenceData.createRequest.conferenceSolutionKey.type,'hangoutsMeet');
      return saved={...event,status:'confirmed',etag:'v1'};
    },
    getEvent:async()=>saved,
    changeEvent:async(calendar,id,etag,times)=>{
      assert.equal(calendar,connection.target);
      assert.equal(id,saved.id);
      assert.equal(etag,saved.etag);
      writes++;
      if (!times) return saved=null;
      saved={...saved,...times,etag:'v2'};
      throw new Error('Network interrupted');
    }
  };
  const service=bookingService(db,provider,options), enabled={...schedule,enabled:true};
  await assert.rejects(service.book(input,enabled,connection),{status:503});
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notification_jobs').get().n,0);
  saved.hangoutLink='https://meet.google.com/abc-defg-hij';
  const result=await service.book(input,enabled,connection);
  assert.ok(saved.description.includes(result.manage));
  const token=result.manage.split('#manage=')[1];
  const move={token,action:'move',original:Date.parse(result.start),start:at('09:00')};
  await assert.rejects(service.manage({...move,token:token.slice(0,-1)+'x'},enabled,connection),{status:403});
  busy=true;
  await assert.rejects(service.manage(move,enabled,connection),{status:409});
  busy=false;
  await assert.rejects(service.manage(move,enabled,connection),/Network interrupted/);
  await assert.rejects(service.book(request('09:00'),enabled,connection),{status:409});
  const next=bookingService(db,provider,options);
  assert.deepEqual((await next.manage({token,action:'view'},enabled,connection)).retry,{action:'move',start:move.start});
  assert.equal((await next.manage(move,enabled,connection)).start,move.start);
  assert.equal(writes,1);
  await assert.rejects(next.manage(move,enabled,connection),{status:409});
  const cancel={token,action:'cancel',original:Date.parse(move.start)};
  assert.equal((await next.manage(cancel,enabled,connection)).state,'released');
  assert.equal(writes,2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_jobs WHERE state='pending'").get().n,0);
  await assert.rejects(next.manage(cancel,enabled,connection),{status:403});
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('London weekday availability follows both 2027 clock changes',async t=>{
  const db=database(t);
  for(const [day,hour] of [['2027-03-26','09'],['2027-03-29','08'],['2027-10-29','08'],['2027-11-01','09']]){
    const service=bookingService(db,null,{demo:true,clock:()=>Date.parse(day+'T06:00:00Z')});
    assert.equal((await service.availability(day,schedule))[0].start,day+'T'+hour+':00:00.000Z');
  }
});

import {services,serviceBooking} from './booking-profiles.mjs';
test('seven services require approval and reviewed assignment, rotating staff cannot silently collapse',()=>{
 const base={...schedule,enabled:true};
 assert.equal(services.size,7);
 for(const [key,[title,duration,type]] of services){
  assert.equal(serviceBooking(key,base,connection,{}).schedule.enabled,false);
  const p={type,target:'owner',conflicts:['owner'],approved:true,schedule:base};
  const read=()=>serviceBooking(key,base,connection,{[key]:p});
  assert.equal(read().schedule.enabled,type==='personal');
  p.confirmedSingleOrganiser=true;
  assert.equal(read().schedule.duration,duration);
  assert.equal(read().schedule.title,title);
  assert.equal(read().connection.target,'owner');
  p.conflicts=[];assert.equal(read().schedule.enabled,false);
 }
 assert.throws(()=>serviceBooking('unknown',base,connection,{}),{status:404});
});
test('appointment types share conflicts, pin duration, and block management through a different service',async t=>{
 const db=database(t);
 const clock=()=>Date.parse('2027-03-28T10:00Z');
 const service=bookingService(db,{}, {demo:true,clock,managementKey:'synthetic',origin:'https://example.invalid'});
 const byName=k=>serviceBooking(k,schedule,connection,{},true).schedule;
 const demo=byName('demo'),website=byName('website-consultation');
 const p=request(),b=await service.book(p,demo,connection);
 assert.equal(Date.parse(b.end)-Date.parse(b.start),1200000);
 assert.match(b.manage,/\/book\/demo\?edit/);
 await assert.rejects(service.book(p,website,connection),{status:409});
 await assert.rejects(service.book(request(),website,connection),{status:409});
 const token=b.manage.split('#manage=')[1];
 await assert.rejects(service.manage({token,action:'view'},website,connection),{status:403});
 assert.equal((await service.manage({token,action:'view'},demo,connection)).id,b.id);
});

test('Local SEO alias honours distinct UK hours, seasonal time change and exceptions',async t=>{
 const db=database(t), clock=()=>Date.parse('2027-03-23T00:00Z');
 const booking=bookingService(db,{}, {demo:true,clock});
 const week=[{start:'06:00',end:'23:00'}],sun=[{start:'14:00',end:'18:00'}];
 const base={...schedule,enabled:true,timezone:'Europe/London',interval:30,days:[0,3,4],horizon:30};
 const p={approved:true,type:'round-robin',confirmedSingleOrganiser:true,target:'one',conflicts:['one'],schedule:base,weekly:{0:sun,3:week,4:week},exceptions:{'2027-03-25':[]}};
 const read=()=>serviceBooking('5-mile-takeover',base,null,{'local-seo':p});
 const service=read().schedule;
 assert.equal(service.service,'local-seo');
 const slots=day=>booking.availability(day,service,null);
 assert.equal((await slots('2027-03-24'))[0].start,'2027-03-24T06:00:00.000Z');
 assert.deepEqual(await slots('2027-03-25'),[]);
 assert.equal((await slots('2027-03-28'))[0].start,'2027-03-28T13:00:00.000Z');
 assert.equal((await slots('2027-03-28')).at(-1).end,'2027-03-28T17:00:00.000Z');
 assert.equal((await slots('2027-03-31')).at(-1).end,'2027-03-31T22:00:00.000Z');
 await assert.rejects(booking.book({...request(),start:'2027-03-28T10:00:00.000Z'},service,null),{status:409});
 p.weekly[0]=[...sun,...sun];assert.throws(read,{status:400});
 delete p.weekly[0];assert.throws(read,{status:400});
});

test('source calendar rules, five-booking cap, retries and cancellation',async t=>{
 const db=database(t),base={...schedule,enabled:true};
 const profile={type:'personal',approved:true,replaceDefault:true,useSourceRules:true,target:'primary',conflicts:['primary'],schedule:{enabled:true}};
 const profiles={'website-consultation':profile};
 const plan=serviceBooking(null,base,null,profiles).schedule;
 assert.equal(plan.dailyLimit,5);
 const api=bookingService(db,{}, {demo:true,clock:()=>Date.parse('2027-03-29T10:00Z'),managementKey:'mock',origin:'https://example.invalid'});
 const day='2027-03-31';
 const available=await api.availability(day,plan,null);
 const input=i=>({...request(),start:available[i*2].start});
 const first=input(0),initial=await api.book(first,plan,null);
 for(let i=1;i<5;i++)await api.book(input(i),plan,null);
 assert.deepEqual(await api.availability(day,plan,null),[]);
 await assert.rejects(api.book(input(5),plan,null),{status:409});
 assert.equal((await api.book(first,plan,null)).id,initial.id);
 const extra=await api.book({...request(),start:'2027-04-01T08:00:00.000Z'},plan,null);
 const change=(b,action)=>({token:b.manage.split('#manage=')[1],original:Date.parse(b.start),action});
 await assert.rejects(api.manage({...change(extra,'move'),start:input(5).start},plan,null),{status:409});
 await api.manage(change(initial,'cancel'),plan,null);
 assert.ok((await api.availability(day,plan,null)).length);
 await api.book(input(5),plan,null);
 assert.deepEqual(await api.availability(day,plan,null),[]);
});

test('calendar windows preserve source limits and use the approved 30 days for blanks',()=>{
 for(const [name,[,duration,type]] of services){
   const p={approved:true,type,useSourceRules:true,confirmedSingleOrganiser:true,target:'one',conflicts:['one'],schedule:{enabled:true}};
   const read=()=>serviceBooking(name,{...schedule,enabled:true},null,{[name]:p}).schedule;
   const expected=({'website-consultation':60,'never-miss-a-call':60,'local-seo-review':6})[name]??30;
   assert.equal(read().horizon,expected);
   p.schedule.horizon=45;
   const plan=read();
   assert.equal(plan.duration,duration);
   assert.equal(bookingDays(plan,Date.parse('2027-03-23T12:00Z')).length,expected);
   assert.equal(plan.interval,name==='local-seo'?60:30);
   assert.equal(plan.timezone,'Europe/London');
   if(name==='demo'){assert.equal(plan.after,10);assert.deepEqual(plan.days,[1,2,3,4])}
   if(name==='local-seo-review'){assert.equal(plan.notice,4320);assert.equal(plan.horizon,6)}
 }
});

test('an existing default booking remains manageable only through the approved original route',async t=>{
 const db=database(t);
 const clock=()=>Date.parse('2027-03-28T10:00Z');
 const api=bookingService(db,{}, {demo:true,clock,managementKey:'synthetic',origin:'https://example.invalid'});
 const b=await api.book(request(),schedule,connection);
 const view={token:b.manage.split('#manage=')[1],action:'view'};
 const profile={type:'personal',approved:true,replaceDefault:true,useSourceRules:true,target:'primary',conflicts:['primary'],schedule:{enabled:true}};
 const current=name=>serviceBooking(name,{...schedule,enabled:true},null,{'website-consultation':profile}).schedule;
 assert.equal((await api.manage(view,current(null),connection)).id,b.id);
 await assert.rejects(api.manage(view,current('website-consultation'),connection),{status:403});
});
