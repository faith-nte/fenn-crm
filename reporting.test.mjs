import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {reportRange,buildReport} from './reporting.mjs';
import {openStore} from './store.mjs';
import {migrateGrowth} from './growth.mjs';
import {migrateBillingNotifications} from './billing-notifications.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
const range=(from,to)=>reportRange(new URLSearchParams({from,to}));
const start=Date.parse('2026-12-23T00:00:00Z'), end=start+86400000;
function fixture(t){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec(`CREATE TABLE contacts(id TEXT);
 CREATE TABLE opportunities(id TEXT,stage TEXT,amount_minor INTEGER,created_at INTEGER);
 CREATE TABLE opportunity_history(opportunity_id TEXT,from_stage TEXT,to_stage TEXT,happened_at INTEGER);
 CREATE TABLE bookings(state TEXT,created_at INTEGER);
 CREATE TABLE notification_jobs(channel TEXT,state TEXT,due_at INTEGER);
 CREATE TABLE billing_notice_jobs(mode TEXT,state TEXT,created_at INTEGER);
 CREATE TABLE campaign_drafts(id TEXT,title TEXT,state TEXT,created_at INTEGER);
 CREATE TABLE campaign_candidates(campaign_id TEXT,contact_id TEXT);
 INSERT INTO contacts VALUES ('1'),('2');
 INSERT INTO opportunities VALUES ('1','won',0,${start}),('2','lost',NULL,${end-1}),('3','new',12300,${end});
 INSERT INTO opportunity_history VALUES ('1','new','qualified',${start}),('1','new','qualified',${start+1}),('2','new','lost',${start+2}),('1','qualified','won',${end});
 INSERT INTO bookings VALUES ('confirmed',${start}),('cancelled',${end-1}),('confirmed',${end});
 INSERT INTO notification_jobs VALUES ('email','sent',${start}),('sms','sent',${start}),('email','failed',${end-1}),('email','sent',${end});
 INSERT INTO billing_notice_jobs VALUES ('live','sent',${start}),('test','failed',${start});
 INSERT INTO campaign_drafts VALUES ('a','Sample A','draft',${start}),('b','Sample B','draft',${end});
 INSERT INTO campaign_candidates VALUES ('a','1'),('a','2'),('b','1');`);
 return db;
}
test('valid inclusive UTC and invalid dates',()=>{assert.equal(range('2026-12-23','2026-12-23').upper,end);for(const pair of [['2026-02-30',''],['2026-12-24','2026-12-23'],['bad','']])assert.throws(()=>range(...pair),RangeError)});
test('cohorts, zero values, unknown and closed conversion',t=>{const r=buildReport(fixture(t),range('2026-12-23','2026-12-23'));assert.equal(r.contacts,null);assert.equal(r.contactsAllTime,2);assert.equal(r.total,2);assert.equal(r.won,1);assert.equal(r.lost,1);assert.equal(r.winRate,.5);assert.equal(r.stages.find(s=>s.stage==='won').amount_minor,0);assert.equal(r.stages.find(s=>s.stage==='lost').amount_minor,null);assert.equal(r.bookingCount,2);assert.equal(r.bookingDays[0].count,2)});
test('distinct stage transitions and email/campaign attribution',t=>{const r=buildReport(fixture(t),range('2026-12-23','2026-12-23'));assert.equal(r.conversions.length,2);assert.ok(r.conversions.every(x=>x.count===1&&x.denominator===2));assert.equal(r.bookingEmail.reduce((n,x)=>n+x.count,0),2);assert.equal(r.billingEmail.length,2);assert.equal(r.campaigns[0].candidates,2);assert.equal(r.campaignDetails[0].candidates,2);assert.equal(r.forwardConversions.find(x=>x.from_stage==='qualified').entered,1);assert.equal(r.forwardConversions.find(x=>x.from_stage==='qualified').converted,0);assert.equal(r.closedEvents[0].stage,'lost');assert.match(r.limitations.join(' '),/attributed sends/);});
test('all-time and empty ranges',t=>{const db=fixture(t);const a=buildReport(db);assert.equal(a.contacts,2);assert.equal(a.total,3);assert.equal(a.bookingCount,3);const e=buildReport(db,range('2026-12-25','2026-12-25'));assert.equal(e.total,0);assert.equal(e.winRate,null);assert.equal(e.bookingCount,0);assert.equal(e.conversions.length,0)});
test('actual migrations and owner-only HTTP report',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'fenn-report-test-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const db=openStore(directory);migrateGrowth(db);migrateBillingNotifications(db);assert.equal(buildReport(db).total,0);db.close();
 const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
 const origin='http://127.0.0.1:'+port;
 const child=spawn(process.execPath,['server.mjs'],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:directory,CRM_DEMO:'1',CRM_DATA_DIR:directory,CRM_PORT:String(port),CRM_ADMIN_PASSWORD:'synthetic-report-only'},stdio:'ignore'});
 t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit')}});
 let ready=false;for(let i=0;i<40;i++){try{ready=(await fetch(origin+'/health')).ok;if(ready)break}catch{}await delay(100)}assert.ok(ready);
 const path='/admin/api/growth/report-summary', headers={Authorization:'Basic '+Buffer.from('admin:synthetic-report-only').toString('base64')};
 assert.equal((await fetch(origin+path)).status,401);
 const res=await fetch(origin+path+'?from=2026-12-23&to=2026-12-23',{headers});assert.equal(res.status,200);assert.equal((await res.json()).contacts,null);
 assert.equal((await fetch(origin+path+'?from=2026-02-30',{headers})).status,400);
});

test('report UI date filtering, accessible table/progress markup and CSV serialization',async t=>{
 const {readFileSync}=await import('node:fs');
 const {runInNewContext}=await import('node:vm');
 const db=fixture(t);
 db.exec("UPDATE campaign_drafts SET title='=SUM(1,2)' WHERE id='a'");
 let download,blob,requested=[],lastStatus;
 class Element{
   constructor(tag){this.tagName=tag;this.children=[];this.events={};this.attrs={};this.value='';this.textContent='';this.disabled=false;}
   append(...nodes){this.children.push(...nodes)} prepend(...nodes){this.children.unshift(...nodes)}
   before(node){this.beforeNode=node} replaceChildren(...nodes){this.children=nodes}
   setAttribute(k,v){this.attrs[k]=v} add(x){this.children.push(x)}
   addEventListener(name,fn){this.events[name]=fn} focus(){}
   click(){if(this.tagName==='a')download=this.download;else this.events.click?.()}
 }
 const area=new Element('div'), exportButton=new Element('button');
 const source=readFileSync('public/admin.js','utf8');
 const fn=source.slice(source.indexOf('async function reportingTools(){'),source.indexOf('async function campaignTools(){'));
 await runInNewContext(fn+'\nreportingTools()',{
   el:id=>id==='growth-report'?area:exportButton,
   document:{createElement:tag=>new Element(tag)},
   Option:class{constructor(label,value){this.label=label;this.value=value}},
   status:(id,message)=>{lastStatus=message},
   api:async path=>{requested.push(path);return buildReport(db,reportRange(new URLSearchParams(path.split('?')[1])))},
   URLSearchParams,Date,Intl,Blob,URL:{createObjectURL:b=>{blob=b;return 'blob:test'},revokeObjectURL:()=>{}},setTimeout:()=>{}
 });
 assert.match(lastStatus,/updated/);assert.equal(exportButton.disabled,false);
 const flatten=e=>[e,...(e.children||[]).flatMap(flatten)];
 assert.ok(flatten(area).some(n=>n.tagName==='progress'&&n.attrs['aria-label']));
 assert.ok(flatten(area).some(n=>n.tagName==='th'&&n.scope==='col'));
 const form=area.beforeNode, dates=flatten(form).filter(n=>n.type==='date');
 dates[0].value='2026-12-23';dates[1].value='2026-12-23';dates[0].events.change();
 assert.equal(exportButton.disabled,true);
 form.events.submit({preventDefault(){}});await delay(0);
 assert.match(requested.at(-1),/from=2026-12-23&to=2026-12-23/);
 assert.equal(exportButton.disabled,false);exportButton.click();assert.equal(download,'fenn-report.csv');
 const csv=await blob.text();assert.match(csv,/"Date from \(UTC\)","2026-12-23"/);assert.match(csv,/"'=SUM\(1,2\)"/);assert.ok(!csv.includes('Sample B'));
});
