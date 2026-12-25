import {chromium} from 'playwright';
import {mkdtempSync,readFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {openStore} from './store.mjs';
import {migrateGrowth,createOpportunity,moveOpportunity,createCampaignDraft} from './growth.mjs';
import {migrateBillingNotifications} from './billing-notifications.mjs';
const directory=mkdtempSync(join(tmpdir(),'fenn-browser-'));
const db=openStore(directory);migrateGrowth(db);migrateBillingNotifications(db);
const start=Date.parse('2026-12-23T00:00:00Z'), end=start+86400000;
for(const id of ['qa1','qa2'])db.prepare('INSERT INTO contacts(id,name,email,phone,tags) VALUES(?,?,?,?,?)').run(id,'Synthetic '+id,id+'@example.invalid','','[]');
createOpportunity(db,{id:'o1',contactId:'qa1',title:'Synthetic won',amountMinor:0},start);
moveOpportunity(db,{id:'o1',expectedVersion:1,stage:'qualified'},start+1);
moveOpportunity(db,{id:'o1',expectedVersion:2,stage:'won'},start+2);
createOpportunity(db,{id:'o2',contactId:'qa2',title:'Synthetic lost',amountMinor:null},start+4);
moveOpportunity(db,{id:'o2',expectedVersion:1,stage:'lost',lostReason:'Synthetic only'},start+5);
createOpportunity(db,{id:'o3',contactId:'qa2',title:'Synthetic future',amountMinor:12000},end);
for(const [id,at,state] of [['b1',start,'confirmed'],['b2',end-1,'released'],['b3',end,'confirmed']]){
 db.prepare('INSERT INTO bookings(id,contact_id,name,email,notes,starts,ends,blocked_from,blocked_until,state,calendar,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,'qa1','Synthetic','qa1@example.invalid','Fixture',at+3600000,at+7200000,at+3600000,at+7200000,state,'demo',at);
 db.prepare('INSERT INTO notification_jobs(id,booking_id,starts,kind,channel,due_at,state,next_at) VALUES(?,?,?,?,?,?,?,?)').run('j'+id,id,at+3600000,'confirmation','email',at,state==='released'?'cancelled':'sent',at);
}
db.prepare('INSERT INTO billing_notice_jobs(key,mode,account_id,type,provider_id,state,created_at,next_at) VALUES(?,?,?,?,?,?,?,?)').run('qa-job','test','acct_synthetic','invoice_request','in_fake','sent',start,start);
createCampaignDraft(db,{id:'c1',title:'=SUM(1,2)',subject:'Fixture campaign',body:'Synthetic',contactIds:['qa1','qa2']},start);
createCampaignDraft(db,{id:'c2',title:'Future excluded campaign',subject:'Fixture campaign',body:'Synthetic',contactIds:['qa2']},end);
db.close();
const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
const origin='http://127.0.0.1:'+port;
const child=spawn(process.execPath,['server.mjs'],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:directory,CRM_DEMO:'1',CRM_DATA_DIR:directory,CRM_PORT:String(port),CRM_URL:origin,CRM_ADMIN_PASSWORD:'fixture-only',CRM_BILLING_EMAIL:'0',CRM_NOTIFICATION_EMAIL:'0',CRM_NOTIFICATION_SMS:'0'},stdio:'inherit'});
const auth='Basic '+Buffer.from('admin:fixture-only').toString('base64');
const screenshots=resolve(process.env.REPORTING_QA_OUTPUT||'../browser-evidence');mkdirSync(screenshots,{recursive:true,mode:0o700});
let browser;
try{
 let ready=false;for(let i=0;i<50;i++){try{ready=(await fetch(origin+'/health')).ok;if(ready)break}catch{}await delay(100)}assert.ok(ready);
 assert.equal((await fetch(origin+'/admin/api/growth/report-summary')).status,401);
 assert.equal((await fetch(origin+'/admin/pipeline')).status,401);
 assert.equal((await fetch(origin+'/admin/api/growth/report-summary?from=2026-02-30',{headers:{Authorization:auth}})).status,400);
 browser=await chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),args:['--disable-dev-shm-usage']});
 for(const [label,width,height] of [['desktop',1366,900],['mobile',390,900]]){
  const context=await browser.newContext({viewport:{width,height},httpCredentials:{username:'admin',password:'fixture-only'},acceptDownloads:true});
  await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
  const page=await context.newPage(), errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+'/admin/pipeline');
  await page.getByText('Report updated.',{exact:true}).waitFor();
  const metric=async name=>page.locator('#growth-report .growth-metrics > div').filter({has:page.getByText(name,{exact:true})}).locator('strong').innerText();
  assert.equal(await metric('Contacts in range'),'2');assert.equal(await metric('Bookings created'),'3');assert.equal(await metric('Open opportunities'),'1');assert.equal(await metric('Won'),'1');assert.equal(await metric('Lost'),'1');
  const board=page.locator('#growth-report');await board.scrollIntoViewIfNeeded();
  const dimensions=await page.evaluate(()=>({viewport:innerWidth,document:document.documentElement.scrollWidth,report:document.querySelector('#growth-report').getBoundingClientRect().width,parent:document.querySelector('#pipeline').getBoundingClientRect().width}));
  console.log(label,'dimensions',JSON.stringify(dimensions));assert.ok(dimensions.document<=width+1,'Page overflow');
  await page.screenshot({path:join(screenshots,label+'-report.png')});
  const select=page.getByLabel('Date range preset');await select.selectOption('7');await page.getByText('Report updated.',{exact:true}).waitFor();assert.equal(await metric('Contacts in range'),'Unavailable');
  await select.selectOption('30');await page.getByText('Report updated.',{exact:true}).waitFor();
  await select.selectOption('custom');assert.equal(await page.evaluate(()=>document.activeElement.name),'from');
  await page.getByLabel('From (UTC)').fill('2026-12-23');await page.getByLabel('To (UTC)').fill('2026-12-23');
  assert.ok(await page.getByRole('button',{name:'Export CSV'}).isDisabled());
  await page.getByRole('button',{name:'Apply dates'}).click();await page.getByText('Report updated.',{exact:true}).waitFor();
  assert.equal(await metric('Contacts in range'),'Unavailable');assert.equal(await metric('Bookings created'),'2');assert.equal(await metric('Open opportunities'),'0');assert.equal(await metric('Win rate (current closed cohort)'),'50.0%');
  const stages=page.locator('#growth-report table').filter({has:page.locator('caption',{hasText:'Pipeline stage breakdown'})});
  assert.match(await stages.innerText(),/Won\s+1\s+1\s+£0\.00/);assert.match(await stages.innerText(),/Lost\s+1\s+0\s+Not valued/);
  assert.ok(await page.getByRole('progressbar').count()>0);
  const summary=page.locator('#growth-report summary').filter({hasText:'Pipeline stage breakdown'});
  await summary.focus();await summary.press('Enter');assert.equal(await summary.evaluate(e=>e.parentElement.open),false);
  await summary.press('Enter');assert.equal(await summary.evaluate(e=>e.parentElement.open),true);
  const d=page.waitForEvent('download');await page.getByRole('button',{name:'Export CSV'}).click();const dl=await d;
  const csv=readFileSync(await dl.path(),'utf8');assert.match(csv,/"Date from \(UTC\)","2026-12-23"/);assert.match(csv,/"'=SUM\(1,2\)"/);assert.ok(!csv.includes('Future excluded campaign'));assert.match(csv,/"Summary","Bookings created","2"/);
  await page.getByLabel('From (UTC)').fill('2026-12-24');await page.getByRole('button',{name:'Apply dates'}).click();await page.getByText('Start date must not follow end date',{exact:true}).waitFor();assert.ok(await page.getByRole('button',{name:'Export CSV'}).isDisabled());
  await select.selectOption('all');await page.getByText('Report updated.',{exact:true}).waitFor();assert.equal(await metric('Bookings created'),'3');
  await page.screenshot({path:join(screenshots,label+'-report-final.png')});
  await page.goto(origin+'/admin/marketing');
  await page.locator('#marketing-statistics').getByText('Email performance',{exact:true}).waitFor();
  assert.equal(await page.locator('[data-marketing-tab]').count(),3);
  await page.screenshot({path:join(screenshots,label+'-marketing.png')});
  for(const [tab,selector] of [['campaigns','.mc-table'],['templates','#template-list button']]){
    await page.locator('[data-marketing-tab="'+tab+'"]').click();
    await page.locator(selector).first().waitFor();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),tab+' overflow');
  }
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Marketing page overflow');
  await page.goto(origin+'/admin/automation');await page.locator('#automation').waitFor({state:'visible'});await page.locator('#graph-workspace select').filter({has:page.locator('option[value=scratch]')}).selectOption('scratch');await page.getByRole('button',{name:'Save draft',exact:true}).waitFor();await page.screenshot({path:join(screenshots,label+'-automation.png')});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Automation page overflow');
  assert.deepEqual(errors,[]);await context.close();console.log(label,'PASS: reporting counts, dates, CSV download, keyboard disclosure, auth, and Marketing/Automation smoke');
 }
}finally{await browser?.close();if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit')}rmSync(directory,{recursive:true,force:true});}
