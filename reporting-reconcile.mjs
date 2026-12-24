// Explicitly read-only; accepts a path but never copies or prints customer records.
import {DatabaseSync} from 'node:sqlite';
import {buildReport,reportRange} from './reporting.mjs';
import assert from 'node:assert/strict';
if(!process.argv[2])throw new Error('Usage: node reporting-reconcile.mjs /path/crm.sqlite [YYYY-MM-DD from] [YYYY-MM-DD to]');
const db=new DatabaseSync(process.argv[2],{readOnly:true});
db.exec('PRAGMA query_only=ON');
try{
 const params=new URLSearchParams();
 if(process.argv[3])params.set('from',process.argv[3]);
 if(process.argv[4])params.set('to',process.argv[4]);
 const range=reportRange(params), r=buildReport(db,range);
 const args=[range.lower,range.upper];
 const count=(sql,...a)=>db.prepare(sql).get(...a).n;
 const direct=(table,col,condition='')=>count('SELECT COUNT(*) n FROM '+table+' WHERE '+col+'>=? AND '+col+'<? '+condition,...args);
 assert.equal(r.contactsAllTime,count('SELECT COUNT(*) n FROM contacts'));
 assert.equal(r.total,direct('opportunities','created_at'));
 for(const s of r.stages){
   const a=db.prepare('SELECT COUNT(*) AS n,COUNT(amount_minor) AS valued,SUM(amount_minor) AS amount FROM opportunities WHERE created_at>=? AND created_at<? AND stage=?').get(...args,s.stage);
   assert.deepEqual([s.count,s.valued,s.amount_minor],[a.n,a.valued,a.amount]);
 }
 assert.equal(r.bookingCount,direct('bookings','created_at'));
 assert.equal(r.bookingEmail.reduce((n,x)=>n+x.count,0),direct('notification_jobs','due_at',"AND channel='email'"));
 assert.equal(r.billingEmail.reduce((n,x)=>n+x.count,0),direct('billing_notice_jobs','created_at'));
 assert.equal(r.campaigns.reduce((n,x)=>n+x.count,0),direct('campaign_drafts','created_at'));
 assert.equal(r.campaignDetails.reduce((n,x)=>n+x.candidates,0),count('SELECT COUNT(*) n FROM campaign_candidates c JOIN campaign_drafts d ON d.id=c.campaign_id WHERE d.created_at>=? AND d.created_at<?',...args));
 assert.equal(r.conversions.reduce((n,x)=>n+x.count,0),count('SELECT COUNT(*) n FROM (SELECT DISTINCT opportunity_id,from_stage,to_stage FROM opportunity_history WHERE happened_at>=? AND happened_at<? AND from_stage IS NOT NULL AND from_stage<>to_stage)',...args));
 console.log(JSON.stringify({range:r.range,contacts:r.contacts,contactsAllTime:r.contactsAllTime,opportunities:r.total,bookings:r.bookingCount,bookingEmail:r.bookingEmail.reduce((n,x)=>n+x.count,0),billingEmail:r.billingEmail.reduce((n,x)=>n+x.count,0),campaigns:r.campaigns.reduce((n,x)=>n+x.count,0),movementPairs:r.conversions.length,matched:true}));
}finally{db.close()}
