import {manageToken} from './rules.mjs';
export async function runJobs(db,send,{now=new Date(),limit=20}={}){
 // A crashed worker may have sent a message already. Flag ambiguous outcomes instead of automatically resending.
 await db.query("UPDATE notification_jobs SET status='needs_review',last_error='Worker interrupted; reconcile provider before retry',updated_at=now() WHERE status='sending' AND updated_at<$1",[new Date(+now-10*60000)]);
 let sent=0,review=0;
 for(let i=0;i<limit;i++){
 const result=await db.query("WITH next AS (SELECT id FROM notification_jobs WHERE status='pending' AND due_at <= $1 ORDER BY due_at FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE notification_jobs j SET status='sending',attempt_count=attempt_count+1,updated_at=now() FROM next WHERE j.id=next.id RETURNING j.*",[now]);
 const j=result.rows[0];if(!j)break;
 try{
 const a=(await db.query('SELECT a.*,c.email,c.phone_e164 FROM appointments a JOIN contacts c ON a.contact_id=c.id WHERE a.id=$1',[j.appointment_id])).rows[0];
 if(!a||(j.kind==='cancellation'?a.status!=='cancelled':a.status!=='confirmed')||(j.kind.startsWith('reminder')&&+new Date(a.start_at)<=+now)){
 await db.query("UPDATE notification_jobs SET status='cancelled',updated_at=now() WHERE id=$1",[j.id]);continue;
 }
 const time=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',dateStyle:'full',timeStyle:'short'}).format(new Date(a.start_at));
 const base=process.env.BASE_URL;if(!base?.startsWith('https://'))throw Error('HTTPS base URL not configured');
 const manage=base+'/manage?id='+a.id+'&token='+manageToken(a.id);
 const message=j.kind==='cancellation'?'Your Fenn Digital booking on '+time+' was cancelled.':'Your Fenn Digital appointment is on '+time+'. Join: '+a.meeting_url+' Manage: '+manage;
 const ref=await send(j.channel,j.channel==='email'?a.email:a.phone_e164,'Fenn Digital appointment',message);
 await db.query("UPDATE notification_jobs SET status='sent',provider_ref=$2,updated_at=now() WHERE id=$1",[j.id,ref??null]);sent++;
 }catch{
 await db.query("UPDATE notification_jobs SET status='needs_review',last_error='Delivery not confirmed; check provider',updated_at=now() WHERE id=$1",[j.id]);review++;
 }
 }
 return {sent,review};
}
