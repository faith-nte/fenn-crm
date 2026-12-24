import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { statistics } from './marketing-stats.mjs';
import { buildReport } from './reporting.mjs';
import { migrateGrowth } from './growth.mjs';
import { migrateBillingNotifications } from './billing-notifications.mjs';
import { migrateCrmAutomation } from './crm-automation.mjs';
import { migrateCampaigns } from './marketing-campaigns.mjs';
import { initNotifications } from './notifications.mjs';

const selection={from:'2026-12-01',to:'2026-12-02'};
const first=Date.parse('2026-12-01T00:00:00Z'), end=first+2*86400000;
function database(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return db;
}
function synthetic(t){
  const db=database(t);
  db.exec(`
    CREATE TABLE marketing_sends(id,campaign_id,title,kind,sent_at,step,status);
    CREATE TABLE native_automation_audit(job_key,state,created_at);
    CREATE TABLE crm_automation_jobs(id,workflow_id,state,trigger);
    CREATE TABLE automation_definitions(id,name);
    CREATE TABLE billing_notice_jobs(key,automation_id,type,state,mode);
    CREATE TABLE notification_jobs(id,state,kind,channel);
    CREATE TABLE activity_events(event_key,created_at);
    INSERT INTO marketing_sends VALUES
      ('a','broadcast','Newsletter','email',${first},1,'sent'),
      ('b','broadcast','Newsletter','email',${end-1},1,'sent'),
      ('c','broadcast','Newsletter','email',${end},1,'sent'),
      ('d','earlier','Earlier','email',${first-1},1,'sent'),
      ('e','welcome','Welcome · 1','sequence',${first},1,'sent'),
      ('f','welcome','Welcome · 2','sequence',${end-1},2,'sent'),
      ('g','ignored','Ignored','sequence',${first},2,'pending');
    INSERT INTO automation_definitions VALUES ('wf','Follow up');
    INSERT INTO crm_automation_jobs VALUES ('n','wf','sent','contact.created'),('e','wf','sent','marketing.step');
    INSERT INTO billing_notice_jobs VALUES ('i',NULL,'invoice_request','sent','live'),('j',NULL,'renewal_receipt','sent','test');
    INSERT INTO native_automation_audit VALUES ('i','sent',${first}),('i','sent',${first+2}),('n','sent',${first}),('j','sent',${first}),('e','sent',${first});
    INSERT INTO notification_jobs VALUES ('r','sent','confirmation','email'),('s','sent','confirmation','sms');
    INSERT INTO activity_events VALUES ('notification-sent:r',${first}),('notification-sent:s',${first});
  `);
  return db;
}

test('inclusive UTC sends, previous equivalent period and deduplicated live workflow totals',t=>{
  const db=synthetic(t),r=statistics(db,selection);
  assert.equal(r.current.sent,7);
  assert.equal(r.previous.sent,1);
  assert.equal(r.previousFrom,'2026-11-29');
  assert.equal(r.previousTo,'2026-11-30');
  assert.equal(r.daily[0].current.sent,5);
  assert.equal(r.daily[0].byType.workflow.sent,3);
  assert.equal(r.daily[1].previous.sent,1);
  assert.equal(r.current.delivered,null);
  assert.equal(r.current.openRate,null);
  assert.equal(r.current.complaints,null);
  assert.equal(r.emails[0].id,'broadcast');
  assert.equal(r.emails[0].lastSent,end-1);
  assert.equal(statistics(db,{...selection,type:'sequence',campaign:'welcome'}).emails.length,2);
  assert.equal(statistics(db,{...selection,type:'workflow',campaign:'wf'}).current.sent,1);
  assert.equal(statistics(db,{...selection,campaign:"x' OR 1=1 --"}).current.sent,0);
});

test('verified per-message flags count once, respect partial coverage, distinguish zero and avoid division by zero',t=>{
  const db=synthetic(t);
  db.exec(`CREATE TABLE marketing_provider_outcomes(kind,send_id,delivered,bounced,unsubscribed,complaints,opened,clicked);
    INSERT INTO marketing_provider_outcomes VALUES
    ('email','a',1,0,1,0,1,1),('email','a',1,0,1,0,1,1),('email','b',1,0,0,0,0,0),
    ('email','d',0,1,0,0,0,0)`);
  const result=statistics(db,{...selection,type:'email'});
  assert.equal(result.current.sent,2);
  assert.equal(result.current.delivered,2);
  assert.equal(result.current.bounced,0);
  assert.equal(result.current.unsubscribed,1);
  assert.equal(result.current.complaints,0);
  assert.equal(result.current.openRate,50);
  assert.equal(result.current.clickRate,50);
  assert.equal(result.previous.bounced,1);
  assert.equal(result.previous.openRate,null);
  assert.equal(statistics(db,selection).current.delivered,null);
});

test('invalid or excessive UTC ranges and unsupported campaign groups rejected',t=>{
  const db=synthetic(t);
  for(const q of [{type:'bulk'},{from:'2026-01-01'}, {...selection,from:'2026-11-31'},
    {...selection,to:'2026-01-01'},{from:'2025-01-01',to:'2026-02-01'}])
    assert.throws(()=>statistics(db,q),RangeError);
});

test('real CRM migrations support empty statistics and updated campaign lifecycle reporting',t=>{
  const db=database(t);
  db.exec('CREATE TABLE contacts(id TEXT PRIMARY KEY); CREATE TABLE bookings(id TEXT PRIMARY KEY,state,created_at);');
  initNotifications(db); migrateGrowth(db); migrateBillingNotifications(db); migrateCrmAutomation(db); migrateCampaigns(db);
  db.exec(`INSERT INTO campaign_drafts VALUES('c','Example','Subject','Body','draft',${first});
    INSERT INTO marketing_campaigns(id,kind,revision,status,audience,steps) VALUES('c','email',1,'paused','{}','[]');`);
  const result=statistics(db,selection);
  assert.equal(result.current.sent,0);
  assert.equal(result.current.delivered,null);
  assert.deepEqual(result.emails,[]);
  const report=buildReport(db);
  assert.equal(report.campaigns[0].state,'paused');
  assert.equal(report.campaignDetails[0].state,'paused');
});
