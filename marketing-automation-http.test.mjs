import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {openStore} from './store.mjs';
test('Marketing, automation and billing draft APIs preserve auth, CSRF and disabled delivery',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'fenn-marketing-http-'));
 const db=openStore(directory);db.prepare("INSERT INTO contacts(id,name,email,phone,tags) VALUES('qa','Synthetic','qa@example.invalid','','[]')").run();db.close();
 const probe=createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');const port=probe.address().port;await new Promise(r=>probe.close(r));
 const origin='http://127.0.0.1:'+port,auth='Basic '+Buffer.from('admin:synthetic-test-only').toString('base64');
 const child=spawn(process.execPath,['server.mjs'],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:directory,CRM_DEMO:'1',CRM_SMTP_HOSTS:'relay.example.invalid',CRM_SMTP_KEY:Buffer.alloc(32,7).toString('base64'),CRM_DATA_DIR:directory,CRM_PORT:String(port),CRM_ADMIN_PASSWORD:'synthetic-test-only',CRM_BILLING_EMAIL:'0'},stdio:'ignore'});
 t.after(async()=>{if(child.exitCode===null){child.kill('SIGTERM');await once(child,'exit')}rmSync(directory,{recursive:true,force:true})});
 let ready=false;for(let n=0;n<40;n++){try{ready=(await fetch(origin+'/health')).ok;if(ready)break}catch{}await delay(100)}assert(ready);
 const get=(path,headers={Authorization:auth})=>fetch(origin+path,{headers});
 const post=(path,body,headers={Authorization:auth,Origin:origin})=>fetch(origin+'/admin/api/'+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 for(const segment of ['developer/email','marketing/library','marketing/campaigns','growth/permission']){
  assert.equal((await post(segment,{},{})).status,401);
  assert.equal((await post(segment,{},{Authorization:auth})).status,403);
  assert.equal((await post(segment,{},{Authorization:auth,Origin:'https://other.invalid'})).status,403);
 }
 const smtp={action:'save',host:'relay.example.invalid',port:587,encryption:'STARTTLS',
  sender:'qa@example.invalid',replyTo:'reply@example.invalid',senderName:'Example',
  username:'synthetic-login',password:'synthetic-password'};
 for(const response of [await post('developer/email',smtp),await get('/admin/api/developer/email')]){
  assert.equal(response.status,200);
  const data=await response.json();
  assert.equal(data.ready,false);
  assert.equal(data.stored,true);
  assert.doesNotMatch(JSON.stringify(data),/username|password|synthetic-login|secret/i);
 }
 assert.equal((await post('developer/email',{action:'verify'})).status,400);
 assert.equal((await post('developer/email',{action:'test',confirmation:'SEND TEST',requestId:crypto.randomUUID()})).status,400);
 assert.equal((await post('marketing/library',{operation:'createFolder',name:'Newsletter'})).status,200);
 assert.equal((await (await get('/admin/api/marketing/templates')).json()).folders[0].name,'Newsletter');
 assert.equal((await get('/admin/api/marketing/statistics?from=invalid&to=invalid')).status,400);
 for(const path of ['/admin/developer','/admin/api/developer/email','/admin/api/marketing/campaigns','/admin/api/marketing/statistics','/admin/marketing','/admin/automation','/admin/api/marketing/templates','/admin/api/automation/workflows','/admin/api/automation/history','/admin/api/automation/definitions']){assert.equal((await get(path,{})).status,401);assert.equal((await get(path)).status,200)}
 const html=await (await get('/admin/marketing')).text();assert.match(html,/id="marketing-link"/);assert.match(html,/id="automation-link"/);assert.match(html,/id="marketing-templates"/);assert.match(html,/id="billing-template"/);
 const data={name:'QA invoice',kind:'transactional',subject:'Invoice {{reference}}',body:'Pay {{payment_link}}'};
 assert.equal((await post('marketing/templates',data,{})).status,401);
 assert.equal((await post('marketing/templates',data,{Authorization:auth})).status,403);
 assert.equal((await post('marketing/templates',data,{Authorization:auth,Origin:'https://other.invalid'})).status,403);
 const created=await post('marketing/templates',data);assert.equal(created.status,201);const template=await created.json();
 const preview=await (await get('/admin/api/marketing/preview?'+new URLSearchParams({id:template.id}))).json();assert.match(preview.body,/Secure payment link/);
 const draft={id:'qa-draft',kind:'invoice',contactId:'qa',description:'Synthetic invoice',amountMinor:1500,daysDue:14,templateId:template.id};
 assert.equal((await post('billing/draft',draft)).status,201);assert.equal((await post('billing/draft',draft)).status,201);
 assert.equal((await post('billing/draft',{...draft,templateId:'builtin-invoice_request'})).status,400);
 const campaignTemplate=await (await post('marketing/templates',{...data,name:'Marketing',kind:'marketing'})).json();
 assert.equal((await post('billing/draft',{...draft,id:'qa-unsafe',templateId:campaignTemplate.id})).status,400);
 const records=await (await get('/admin/api/billing/records')).json();assert.equal(records.length,1);assert.equal(records[0].status,'local_draft');
 const automations=await (await get('/admin/api/automation/definitions')).json();assert.equal(automations.definitions.length,10);
 const config={name:'QA automation',trigger:'invoice_request',conditionKind:'any',action:'send_email',templateId:template.id,minAmount:0,delaySeconds:60};
 assert.equal((await post('automation/definitions',config,{})).status,401);
 assert.equal((await post('automation/definitions',config,{Authorization:auth})).status,403);
 assert.equal((await post('automation/definitions',config,{Authorization:auth,Origin:'https://other.invalid'})).status,403);
 const automation=await (await post('automation/definitions',config)).json();assert.equal(automation.status,'draft');
 const action={id:automation.id,expectedRevision:automation.revision,operation:'test'};
 assert.equal((await post('automation/action',action,{})).status,401);
 assert.equal((await post('automation/action',action,{Authorization:auth})).status,403);
 const simulation=await (await post('automation/action',action)).json();assert.equal(simulation.simulated,true);assert.match(simulation.preview.body,/Secure payment link/);
 assert.equal((await post('automation/action',{...action,operation:'activate'})).status,400);
 assert.match(html,/id="automation-new"/);assert.match(html,/id="automation-search"/);assert.match(html,/id="automation-select"/);assert.doesNotMatch(html,/class="workflow-list"/);
 const testResult=await post('marketing/test',{templateId:template.id,requestId:'synthetic',confirmation:'SEND TEST'});assert.equal(testResult.status,400);
 assert.equal((await (await get('/admin/api/billing/notifications')).json()).active,false);
});
