import { reportRange } from './reporting.mjs';

const DAY=86400000;
const iso=ms=>new Date(ms).toISOString().slice(0,10);
const kindNames=['email','workflow','sequence'];
const outcomes=['delivered','bounced','unsubscribed','complaints','opened','clicked'];

// Each source returns one row per accepted email. Only aggregate fields leave this module.
// Scheduled, drafted, simulated and unconfirmed records have no place in this cohort.
const sends=`
WITH accepted AS (
  SELECT job_key, MIN(created_at) AS sent_at
  FROM native_automation_audit WHERE state='sent' GROUP BY job_key
), sends AS (
  SELECT id AS send_id,campaign_id,title,kind,sent_at,step FROM marketing_sends
  WHERE status='sent' AND kind IN ('email','sequence')
  UNION ALL
  SELECT j.id,j.workflow_id,d.name,'workflow',a.sent_at,NULL
  FROM crm_automation_jobs j JOIN accepted a ON a.job_key=j.id
  JOIN automation_definitions d ON d.id=j.workflow_id
  WHERE j.state='sent' AND j.trigger<>'marketing.step'
  UNION ALL
  SELECT j.key,COALESCE(j.automation_id,'legacy:'||j.type),COALESCE(d.name,replace(j.type,'_',' ')),
    'workflow',a.sent_at,NULL
  FROM billing_notice_jobs j JOIN accepted a ON a.job_key=j.key
  LEFT JOIN automation_definitions d ON d.id=COALESCE(j.automation_id,'legacy:'||j.type)
  WHERE j.state='sent' AND j.mode='live'
  UNION ALL
  SELECT j.id,'booking:'||j.kind,'Booking · '||j.kind,'workflow',a.created_at,NULL
  FROM notification_jobs j JOIN activity_events a ON a.event_key='notification-sent:'||j.id
  WHERE j.state='sent' AND j.channel='email'
)`;

function accumulator(){
  return {sent:0,delivered:0,bounced:0,unsubscribed:0,complaints:0,opened:0,clicked:0};
}
function add(bucket,row) {
  bucket.sent++;
  for(const key of outcomes){
    // A missing flag means unknown coverage. An explicit zero means observed absence.
    if(bucket[key]===null)continue;
    if((key==='opened'||key==='clicked') && row.delivered===0)continue;
    if(row[key]===0||row[key]===1)bucket[key]+=row[key];
    else bucket[key]=null;
  }
}
function summarize(bucket) {
  const result={...bucket};
  if(!result.sent)for(const key of outcomes)result[key]=null;
  for(const [key,name] of [['opened','openRate'],['clicked','clickRate']]){
    if(!result.delivered)result[key]=null;
    result[name]=result[key]===null?null:100*result[key]/result.delivered;
  }
  return result;
}

export function statistics(db,query={},now=Date.now()){
  const type=query.type||'all', campaign=query.campaign||'';
  if(!['all',...kindNames].includes(type)||campaign.length>200)throw new RangeError('Choose a supported email type and campaign');
  if(Boolean(query.from)!==Boolean(query.to))throw new RangeError('Select both dates');
  const range=reportRange(new URLSearchParams({
    from:query.from||iso(now-29*DAY), to:query.to||iso(now)
  }));
  const {lower,upper,from,to}=range;
  const days=(upper-lower)/DAY;
  if(days>366)throw new RangeError('Choose up to 366 days');
  const priorStart=lower-days*DAY;
  const current=accumulator(),previous=accumulator(),top=new Map();
  const daily=Array.from({length:days},(_,i)=>({
    date:iso(lower+i*DAY),priorDate:iso(priorStart+i*DAY),
    current:accumulator(),previous:accumulator(),
    byType:Object.fromEntries(kindNames.map(k=>[k,accumulator()]))
  }));
  // Combine authenticated SMTP evidence with any installed read-only integration.
  // Grouping prevents duplicate callback rows from inflating the send denominator.
  const tracked=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='marketing_provider_outcomes' AND type IN ('view','table')").get();
  const join=tracked?`LEFT JOIN (
    SELECT kind,send_id,${outcomes.map(k=>'MAX('+k+') AS '+k).join(',')}
    FROM marketing_provider_outcomes GROUP BY kind,send_id
  ) p ON s.kind=p.kind AND s.send_id=p.send_id`:'';
  const smtp=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='smtp_outcomes'").get();
  const evidence=outcomes.map(k=>tracked&&smtp?
    `CASE WHEN p.${k}=1 THEN 1 ELSE COALESCE(m.${k},p.${k}) END AS ${k}`:
    (smtp?'m.':'p.')+k);
  const smtpJoin=smtp?'LEFT JOIN smtp_outcomes m ON m.send_id=s.send_id':'';
  const sql=sends+` SELECT s.campaign_id,s.title,s.kind,s.sent_at,s.step
    ${tracked||smtp?','+evidence.join(','):''}
    FROM sends s ${join} ${smtpJoin} WHERE s.sent_at>=? AND s.sent_at<?
    AND (?='all' OR s.kind=?) AND (?='' OR s.campaign_id=?)`;
  for(const row of db.prepare(sql).iterate(priorStart,upper,type,type,campaign,campaign)){
    if(row.sent_at<lower){
      add(previous,row);
      add(daily[Math.floor((row.sent_at-priorStart)/DAY)].previous,row);
      continue;
    }
    add(current,row);
    const slot=daily[Math.floor((row.sent_at-lower)/DAY)];
    add(slot.current,row);
    add(slot.byType[row.kind],row);
    const key=JSON.stringify([row.kind,row.campaign_id,row.step]);
    if(!top.has(key))top.set(key,{id:row.campaign_id,title:row.title,kind:row.kind,step:row.step,lastSent:0,totals:accumulator()});
    const email=top.get(key);
    email.lastSent=Math.max(email.lastSent,row.sent_at);
    add(email.totals,row);
  }
  return {
    from,to,type,campaign,previousFrom:iso(priorStart),previousTo:iso(lower-DAY),
    current:summarize(current), previous:summarize(previous),
    daily:daily.map(d=>({...d,current:summarize(d.current),previous:summarize(d.previous),
      byType:Object.fromEntries(kindNames.map(k=>[k,summarize(d.byType[k])]))})),
    emails:[...top.values()].map(({totals,...meta})=>({...meta,...summarize(totals)}))
      .sort((a,b)=>b.sent-a.sent||b.lastSent-a.lastSent)
  };
}
