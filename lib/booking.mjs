import {transaction} from './db.mjs';
import {validateBooking,notificationSchedule,proposedSlots,manageToken,equal,InputError} from './rules.mjs';
export class Conflict extends Error{}
export class Pending extends Error{}
export async function availableSlots(db,calendar,now=new Date()){
 const slots=proposedSlots(now);if(!slots.length)return [];
 const end=new Date(+new Date(slots.at(-1))+1800000).toISOString();
 const busy=await calendar.busy(slots[0],end);
 const {rows}=await db.query("SELECT start_at FROM appointments WHERE status IN ('pending','confirmed','cancel_pending') AND start_at BETWEEN $1 AND $2",[slots[0],end]);
 const held=new Set(rows.map(x=>+new Date(x.start_at)));
 return slots.filter(s=>!held.has(+new Date(s))&&!busy.some(b=>+new Date(b.start)<+new Date(s)+1800000&&+new Date(b.end)>+new Date(s)));
}
export async function book(db,calendar,raw,now=new Date()){
 const b=validateBooking(raw,now);
 let a;
 try{
 a=await transaction(db,async c=>{
  const prior=(await c.query('SELECT a.*,c.email FROM appointments a JOIN contacts c ON c.id=a.contact_id WHERE booking_request_id=$1',[b.request_id])).rows[0];
  if(prior){if(prior.email!==b.email||+new Date(prior.start_at)!==+new Date(b.start_at))throw new Conflict('Booking request already used.');return {...prior,replay:true}}
  const contact=(await c.query('INSERT INTO contacts(first_name,last_name,email,phone_e164) VALUES($1,$2,$3,$4) ON CONFLICT(email) DO UPDATE SET updated_at=now() RETURNING id',[b.first_name,b.last_name,b.email,b.phone])).rows[0];
  return (await c.query('INSERT INTO appointments(contact_id,start_at,end_at,reason,booking_request_id) VALUES($1,$2,$3,$4,$5) RETURNING *',[contact.id,b.start_at,b.end_at,b.reason,b.request_id])).rows[0];
 });
 }catch(e){if(e.code==='23505')throw new Conflict('Slot no longer available.');throw e}
 if(a.replay){if(a.status==='confirmed')return {id:a.id,status:'confirmed'};throw new Pending('This request was received. Please contact support before retrying.')}
 // Do not release a reservation if the outcome of an external write is uncertain.
 let event;
 try{
  if((await calendar.busy(b.start_at,b.end_at)).length){
   await db.query("UPDATE appointments SET status='failed',updated_at=now() WHERE id=$1",[a.id]);throw new Conflict('Slot no longer available.');
  }
  event=await calendar.create({...a,start_at:b.start_at,end_at:b.end_at});
  if(!event?.id||!event.hangoutLink)throw Error('Calendar event or Meet link not confirmed');
  await transaction(db,async c=>{
   await c.query("UPDATE appointments SET status='confirmed',google_event_id=$2,meeting_url=$3,updated_at=now() WHERE id=$1 AND status='pending'",[a.id,event.id,event.hangoutLink]);
   await c.query("INSERT INTO activity_events(contact_id,appointment_id,event_type,concise_summary) VALUES($1,$2,'booking_confirmed','Appointment confirmed')",[a.contact_id,a.id]);
   for(const n of notificationSchedule(b.start_at,now)){
    for(const channel of ['email','sms'])await c.query('INSERT INTO notification_jobs(appointment_id,channel,kind,due_at,idempotency_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT(idempotency_key) DO NOTHING',[a.id,channel,n.kind,n.due,a.id+':'+channel+':'+n.kind]);
   }
  });
  return {id:a.id,status:'confirmed'};
 }catch(e){if(e instanceof Conflict)throw e;throw new Pending('Your booking is pending verification. Please contact Fenn Digital before retrying.')}
}
export async function cancel(db,calendar,id,token,now=new Date()){
 if(!/^[0-9a-f-]{36}$/i.test(id)||!equal(token,manageToken(id)))throw new InputError('Invalid link.');
 const a=(await db.query('SELECT * FROM appointments WHERE id=$1',[id])).rows[0];
 if(!a||+new Date(a.start_at)<=+now)throw new InputError('Appointment cannot be cancelled.');
 if(a.status==='cancelled')return {status:'cancelled'};
 if(a.status!=='confirmed'&&a.status!=='cancel_pending')throw new Conflict('Appointment needs owner review.');
 await db.query("UPDATE appointments SET status='cancel_pending',updated_at=now() WHERE id=$1 AND status='confirmed'",[id]);
 try{await calendar.remove(a.google_event_id)}catch{throw new Pending('Cancellation is pending verification.')}
 await transaction(db,async c=>{
  const r=await c.query("UPDATE appointments SET status='cancelled',updated_at=now() WHERE id=$1 AND status='cancel_pending' RETURNING id",[id]);
  if(!r.rows.length)return;
  await c.query("UPDATE notification_jobs SET status='cancelled',updated_at=now() WHERE appointment_id=$1 AND status='pending'",[id]);
  await c.query("INSERT INTO activity_events(contact_id,appointment_id,event_type,concise_summary) VALUES($1,$2,'booking_cancelled','Appointment cancelled')",[a.contact_id,id]);
  for(const ch of ['email','sms'])await c.query("INSERT INTO notification_jobs(appointment_id,channel,kind,due_at,idempotency_key) VALUES($1,$2,'cancellation',now(),$3) ON CONFLICT(idempotency_key) DO NOTHING",[id,ch,id+':'+ch+':cancellation']);
 });
 return {status:'cancelled'};
}
