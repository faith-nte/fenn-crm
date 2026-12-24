import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHmac} from 'node:crypto';
import {migrateBilling} from './stripe-billing.mjs';
import {triggerDefinitions,saveWorkflow,saveTemplate,setBillingOverride,automationHistory} from './marketing-automation.mjs';
import {billingNotificationService,migrateBillingNotifications,safeStripeLink,renderBillingTemplate,billingTemplates} from './billing-notifications.mjs';
const now=Date.UTC(2026,11,23,12),N=now/1000;
function fixture(mode='test',opts={}){
 const db=new DatabaseSync(':memory:');
 db.exec("CREATE TABLE contacts(id TEXT PRIMARY KEY,name TEXT,email TEXT); INSERT INTO contacts VALUES('c','Alex Customer','alex@example.invalid'); CREATE TABLE payment_subscriptions(contact_id TEXT,product TEXT,provider TEXT,provider_id TEXT,active_snapshot INTEGER);");
 migrateBilling(db);migrateBillingNotifications(db);
 const a='acct_Example',record=(id,kind,provider,sub=null)=>db.prepare("INSERT INTO stripe_billing_records(id,contact_id,kind,mode,description,amount_minor,currency,period,status,account_id,customer_id,provider_id,subscription_id,created_at,updated_at) VALUES(?,?,?,?,?,15000,'gbp','month','open',?,?,?,?,?,?)").run(id,'c',kind,mode,'Website care',a,'cus_Example',provider,sub,now,now);
 record('r','invoice','in_Example');record('s','subscription','cs_'+mode+'_Example','sub_Example');
 const customer={id:'cus_Example',email:'alex@example.invalid'};
 const invoice={id:'in_Example',customer:customer.id,customer_email:customer.email,status:'open',currency:'gbp',collection_method:'send_invoice',amount_due:15000,amount_paid:15000,number:'TEST-001',due_date:N+7*86400,hosted_invoice_url:'https://invoice.stripe.com/i/example',status_transitions:{paid_at:N}};
 const sub={id:'sub_Example',customer:customer.id,status:'active',items:{data:[{quantity:1,current_period_end:N+7*86400,price:{currency:'gbp',unit_amount:15000,recurring:{usage_type:'licensed',interval:'month',interval_count:1}}}]}};
 const checkout={id:'cs_'+mode+'_Example',customer:customer.id,mode:'subscription',status:'open',expires_at:N+3600,currency:'gbp',amount_subtotal:15000,url:'https://checkout.stripe.com/c/pay/example'};
 const sent=[];let clock=now;const req=async(m,p)=>{assert.equal(m,'GET');let x={'/account':{id:a},'/customers/cus_Example':customer,'/invoices/in_Example':invoice,'/subscriptions/sub_Example':sub,['/checkout/sessions/'+checkout.id]:checkout}[p];if(!x)throw Error('Unknown path');return x};
 const live={deliveryTypes:triggerDefinitions.map(t=>t.id),configured:mode==='live',webhookConfigured:true,webhookSecret:'whsec_example',enabled:mode==='live',accountId:a,portal:'https://billing.stripe.com/p/login/Example',mailbox:'billing@example.invalid',start:now-1000,...opts.live};
 if(!Object.hasOwn(live,"deliveryFrom"))live.deliveryFrom=live.start;
 const restart=()=>billingNotificationService(db,{config:{configured:mode==='test',mode:'test'},live,requests:{test:req,live:req},customerPortal:opts.customerPortal,mail:{send:opts.send|| (async m=>sent.push(m))},gmail:{mailbox:()=>opts.mailbox||'billing@example.invalid'},now:()=>clock});
 const service=restart();
 const event=(type,p='in_Example',fields={})=>service.captureStripeEvent({type,livemode:mode==='live',created:N,data:{object:{id:p,...fields}}},a);
 return {db,service,live,restart,sent,invoice,sub,customer,checkout,event,advance:ms=>clock+=ms,states:()=>db.prepare('SELECT type,state,reason FROM billing_notice_jobs ORDER BY type').all().map(x=>[x.type,x.state])};
}
test('secure link host and portal path validation',()=>{assert(safeStripeLink('https://billing.stripe.com/p/login/Ab12','portal'));for(const url of ['http://billing.stripe.com/p/login/A','https://billing.stripe.com.evil/p/login/A','https://billing.stripe.com/p/session/xyz','https://billing.stripe.com/p/login/A?x=1','https://evil.test@billing.stripe.com/p/login/A'])assert.equal(safeStripeLink(url,'portal'),null)});
test('all four templates include portal and use appropriate amount/date',()=>{for(const t of billingTemplates){const m=renderBillingTemplate(t.id,{name:'Alex',portal:'portal',service:'Website',amount:15000,reference:'A',due:N,paid:N,link:'invoice',cycle:'month'});assert(m.body.includes('portal'));assert(m.body.includes('£150.00'));assert(!m.subject.includes('\n'));}});
test('sandbox simulates only, deduplicates and includes scheduled reminder',async()=>{const f=fixture();f.event('invoice.finalized');f.event('invoice.finalized');f.service.captureAction({provider_id:f.checkout.id,account_id:'acct_Example',mode:'test',kind:'subscription',status:'checkout_pending'},'prepare');await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','simulated'],['subscription_checkout','simulated'],['subscription_renewal','simulated']]);assert.equal(f.sent.length,0)});
test('live request and receipt each once with same customer and portal',async()=>{const f=fixture('live');f.event('invoice.finalized');await f.service.tick();f.invoice.status='paid';f.event('invoice.paid');f.event('invoice.paid');await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','sent'],['payment_receipt','sent'],['subscription_renewal','sent']]);assert.equal(f.sent.length,3);assert(f.sent.every(x=>x.contactId==='c'&&x.body.includes('billing.stripe.com/p/login/Example')&&/^[a-f0-9-]{36}$/.test(x.requestId)))});
test('disabled/mismatched mailbox never queues live events',async()=>{const f=fixture('live',{mailbox:'other@example.invalid'});f.event('invoice.finalized');await f.service.tick();assert.equal(f.states().length,0);assert.equal(f.sent.length,0)});
test('recipient mismatch, cancelled subscription and invalid amount prevent sends',async()=>{const f=fixture('live');f.customer.email='different@example.invalid';f.sub.cancel_at_period_end=true;f.event('invoice.finalized');await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','skipped']]);assert.equal(f.sent.length,0)});
test('no charge or email on draft, void, or zero paid invoice',async()=>{const f=fixture('live');f.sub.cancel_at_period_end=true;f.invoice.status='draft';f.event('invoice.finalized');await f.service.tick();f.invoice.status='paid';f.invoice.amount_paid=0;f.event('invoice.paid');await f.service.tick();assert.equal(f.sent.length,0);assert.deepEqual(f.states(),[['invoice_request','skipped'],['payment_receipt','skipped']])});
test('renewal after changed date is skipped and a cancelled sub does not remind',async()=>{const f=fixture('live');f.sub.items.data[0].current_period_end=N+8*86400;await f.service.tick();assert.equal(f.states().length,0);f.advance(86400000);f.sub.cancel_at_period_end=true;await f.service.tick();assert.equal(f.sent.length,0)});
test('same durable message ID reused after failure',async()=>{const ids=[];const f=fixture('live',{send:async m=>{ids.push(m.requestId);if(ids.length===1)throw Error('temporary')}});f.sub.cancel_at_period_end=true;f.event('invoice.finalized');await f.service.tick();f.advance(60001);await f.service.tick();assert.equal(ids.length,2);assert.equal(ids[0],ids[1]);assert.deepEqual(f.states(),[['invoice_request','sent']])});
test('signed live webhook verifies mode, timestamp, account and dedupes',async()=>{const f=fixture('live');f.sub.cancel_at_period_end=true;const e={id:'evt_Example',type:'invoice.finalized',created:N,livemode:true,data:{object:{id:'in_Example'}}};const body=Buffer.from(JSON.stringify(e)),sig='t='+N+',v1='+createHmac('sha256','whsec_example').update(N+'.').update(body).digest('hex');await assert.rejects(f.service.liveWebhook(body,'bad'));await f.service.liveWebhook(body,sig);await f.service.liveWebhook(body,sig);await f.service.tick();assert.equal(f.sent.length,1)});

const enable=(f,trigger,changes={})=>saveWorkflow(f.db,{trigger,enabled:true,templateId:'builtin-'+trigger,conditionKind:'any',minAmount:0,action:'send_email',...changes});
test('invoice reminders are watched from a new event, deduplicated and only for manual collection',async()=>{const f=fixture();enable(f,'invoice_due_7d');enable(f,'invoice_due_24h');enable(f,'invoice_overdue');f.sub.cancel_at_period_end=true;await f.service.tick();assert.equal(f.states().length,0);f.event('invoice.finalized');f.event('invoice.finalized');f.advance(3600001);await f.service.tick();assert.deepEqual(f.states(),[['invoice_due_7d','simulated'],['invoice_request','simulated']]);f.advance(6*86400000);await f.service.tick();assert(f.states().some(x=>x[0]==='invoice_due_24h'&&x[1]==='simulated'));f.advance(86400000);await f.service.tick();assert(f.states().some(x=>x[0]==='invoice_overdue'&&x[1]==='simulated'));assert.equal(f.sent.length,0)});
test('paid and voided invoices cancel queued requests and prevent future reminders',async()=>{const f=fixture();enable(f,'invoice_due_7d');f.sub.cancel_at_period_end=true;f.event('invoice.finalized');f.invoice.status='paid';f.event('invoice.paid');await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','skipped'],['payment_receipt','simulated']]);assert.equal(f.db.prepare('SELECT count(*) n FROM native_invoice_watch').get().n,0);const g=fixture();g.sub.cancel_at_period_end=true;g.event('invoice.finalized');g.event('invoice.voided');await g.service.tick();assert.deepEqual(g.states(),[['invoice_request','skipped']])});
test('automatic collection uses renewal trigger, never manual invoice due notifications',async()=>{const f=fixture();enable(f,'invoice_due_7d');f.invoice.collection_method='charge_automatically';f.event('invoice.finalized');await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','skipped'],['subscription_renewal','simulated']])});
test('renewal receipt and ordinary receipt share a dedupe key',async()=>{const f=fixture();f.sub.cancel_at_period_end=true;f.invoice.status='paid';f.invoice.billing_reason='subscription_cycle';f.event('invoice.paid','in_Example',{billing_reason:'subscription_cycle'});f.event('invoice.paid');await f.service.tick();assert.deepEqual(f.states(),[['renewal_receipt','simulated']])});
test('declined live payment fails closed without an authorised customer-specific portal',async()=>{const f=fixture('live');enable(f,'payment_failed');f.sub.cancel_at_period_end=true;f.invoice.attempt_count=1;f.event('invoice.payment_failed');await f.service.tick();assert.deepEqual(f.states(),[['payment_failed','skipped']]);assert.equal(f.sent.length,0);assert.match(automationHistory(f.db)[0].reason,/portal session not authorised/)});
test('decline notice validates the injected customer portal against the linked customer, no live transport writes',async()=>{const f=fixture('live',{customerPortal:async ({customerId})=>({customer:customerId,url:'https://billing.stripe.com/p/session?secret=TEST_SYNTHETIC_ONLY'})});enable(f,'payment_failed');f.sub.cancel_at_period_end=true;f.invoice.attempt_count=1;f.event('invoice.payment_failed');f.event('invoice.payment_failed');await f.service.tick();assert.equal(f.sent.length,1);assert.match(f.sent[0].body,/billing.stripe.com\/p\/session\?secret=TEST_SYNTHETIC_ONLY/);const g=fixture('live',{customerPortal:async()=>({customer:'cus_Other',url:'https://billing.stripe.com/p/session?secret=TEST_SYNTHETIC_ONLY'})});enable(g,'payment_failed');g.sub.cancel_at_period_end=true;g.invoice.attempt_count=1;g.event('invoice.payment_failed');await g.service.tick();assert.equal(g.sent.length,0)});
test('verified cancellation produces a single notice; renewal is cancelled',async()=>{const f=fixture();enable(f,'subscription_cancelled');f.sub.status='canceled';f.event('customer.subscription.deleted','sub_Example');f.event('customer.subscription.deleted','sub_Example');await f.service.tick();assert.deepEqual(f.states(),[['subscription_cancelled','simulated']])});
test('workflow conditions, disabled queued jobs and pinned override versions are enforced',async()=>{const f=fixture('live');f.sub.cancel_at_period_end=true;const t=saveTemplate(f.db,{name:'Custom invoice',kind:'transactional',subject:'Custom invoice',body:'Pay {{payment_link}}: {{amount}}'});setBillingOverride(f.db,'r',t.id);f.event('invoice.finalized');saveTemplate(f.db,{...t,expectedVersion:1,body:'Edited template'});await f.service.tick();assert.equal(f.sent[0].body,'Pay https://invoice.stripe.com/i/example: £150.00');assert.deepEqual(automationHistory(f.db).map(x=>x.state),['sent','sending','pending']);const g=fixture('live');g.sub.cancel_at_period_end=true;enable(g,'invoice_request',{minAmount:999999});g.event('invoice.finalized');await g.service.tick();assert.equal(g.sent.length,0);const h=fixture('live');h.sub.cancel_at_period_end=true;h.event('invoice.finalized');enable(h,'invoice_request',{enabled:false});await h.service.tick();assert.equal(h.sent.length,0)});
test('rotated signature rejects former secret and accepts new signature',async()=>{const f=fixture('live',{live:{webhookSecret:'whsec_rotated_synthetic'}});f.sub.cancel_at_period_end=true;const e={id:'evt_Rotation',type:'invoice.finalized',created:N,livemode:true,data:{object:{id:'in_Example'}}};const body=Buffer.from(JSON.stringify(e)),sign=secret=>'t='+N+',v1='+createHmac('sha256',secret).update(N+'.').update(body).digest('hex');await assert.rejects(f.service.liveWebhook(body,sign('whsec_example')));await f.service.liveWebhook(body,sign('whsec_rotated_synthetic'));await f.service.tick();assert.equal(f.sent.length,1)});

test('database automation delays native jobs, preserves dedupe and cancels old activation after pause',async()=>{
 const {definitions,saveDefinition,definitionAction}=await import('./automation-definitions.mjs');
 const {triggerDefinitions}=await import('./marketing-automation.mjs');
 const f=fixture();f.sub.cancel_at_period_end=true;
 const legacy=definitions(f.db,triggerDefinitions).definitions.find(d=>d.trigger==='invoice_request');
 const act=(d,operation)=>definitionAction(f.db,{id:d.id,expectedRevision:d.revision,operation},{at:now-5000});
 act(legacy,'pause');
 const config={name:'Delayed invoice',description:'',trigger:'invoice_request',action:'send_email',templateId:'builtin-invoice_request',conditionKind:'any',minAmount:0,delaySeconds:120};
 let d=act(saveDefinition(f.db,config,triggerDefinitions),'activate');
 f.event('invoice.finalized');f.event('invoice.finalized');
 assert.equal(f.db.prepare('SELECT count(*) n FROM billing_notice_jobs').get().n,1);
 assert.equal(f.db.prepare('SELECT next_at FROM billing_notice_jobs').get().next_at,now+120000);
 await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','pending']]);
 d=act(d,'pause');d=act(d,'activate');f.advance(120001);await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','skipped']]);assert.equal(f.sent.length,0);
});
test('delayed native event runs once after due time in sandbox and preactivation events are ignored',async()=>{
 const {definitions,saveDefinition,definitionAction}=await import('./automation-definitions.mjs');
 const {triggerDefinitions}=await import('./marketing-automation.mjs');
 const f=fixture();f.sub.cancel_at_period_end=true;
 const legacy=definitions(f.db,triggerDefinitions).definitions.find(d=>d.trigger==='invoice_request');
 definitionAction(f.db,{id:legacy.id,expectedRevision:legacy.revision,operation:'pause'});
 const d=saveDefinition(f.db,{name:'Delay',trigger:'invoice_request',action:'send_email',templateId:'builtin-invoice_request',conditionKind:'any',minAmount:0,delaySeconds:60},triggerDefinitions);
 definitionAction(f.db,{id:d.id,expectedRevision:d.revision,operation:'activate'},{at:now-1000});
 f.service.captureStripeEvent({type:'invoice.finalized',livemode:false,created:N-2,data:{object:{id:'in_Example'}}},'acct_Example');
 assert.equal(f.states().length,0);f.event('invoice.finalized');await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','pending']]);
 f.advance(60001);await f.service.tick();f.event('invoice.finalized');await f.service.tick();assert.deepEqual(f.states(),[['invoice_request','simulated']]);assert.equal(f.sent.length,0);
});

test('signed historical events acknowledged; post-cutover events durably queued while mail disabled, replay once after restart',async()=>{
 const f=fixture('live',{live:{enabled:false,start:now}});f.sub.cancel_at_period_end=true;f.invoice.status='paid';
 const sign=async(service,time,type='invoice.paid')=>{const body=Buffer.from(JSON.stringify({id:'evt_Cutover',type,livemode:true,created:time,data:{object:{id:'in_Example'}}}));const sig='t='+N+',v1='+createHmac('sha256','whsec_example').update(N+'.').update(body).digest('hex');return service.liveWebhook(body,sig)};
 await sign(f.service,N-1);assert.equal(f.states().length,0);await sign(f.service,N);await sign(f.service,N);
 await f.service.tick();assert.deepEqual(f.states(),[['payment_receipt','pending']]);assert.equal(f.sent.length,0);
 f.live.enabled=true;const resumed=f.restart();await resumed.tick();await sign(resumed,N);await resumed.tick();
 assert.deepEqual(f.states(),[['payment_receipt','sent']]);assert.equal(f.sent.length,1);
});
test('authoritative historical paid timestamp suppresses a newly created webhook',async()=>{
 const f=fixture('live',{live:{start:now}});f.invoice.status='paid';f.invoice.status_transitions.paid_at=N-1;f.sub.cancel_at_period_end=true;
 f.event('invoice.paid');await f.service.tick();assert.deepEqual(f.states(),[['payment_receipt','skipped']]);assert.equal(f.sent.length,0);
});
test('persisted cutover cannot be moved backwards on restart and unsigned historical jobs are held',async()=>{
 const f=fixture('live',{live:{start:now}});f.sub.cancel_at_period_end=true;f.event('invoice.finalized');
 f.live.start=now-1000;const changed=f.restart();assert.equal(changed.status().cutoverAt,now);assert.equal(changed.active(),false);await changed.tick();assert.equal(f.sent.length,0);
 f.live.start=now;f.db.prepare('UPDATE billing_notice_jobs SET source_at=NULL').run();await f.restart().tick();assert.deepEqual(f.states(),[['invoice_request','held']]);assert.equal(f.sent.length,0);
});
test('future cutover does not send or queue pre-cutover events',async()=>{
 const f=fixture('live',{live:{start:now+1000}});f.sub.cancel_at_period_end=true;f.event('invoice.finalized');await f.service.tick();assert.equal(f.states().length,0);assert.equal(f.service.active(),false);f.advance(1000);assert.equal(f.service.active(),true);
});
test('delayed handover holds prior receipts and refuses a moved delivery boundary',async()=>{
 const f=fixture('live',{live:{enabled:false,start:now,deliveryFrom:now+60000}});
 f.sub.cancel_at_period_end=true;f.invoice.status='paid';f.event('invoice.paid');
 assert.equal(f.service.status().deliveryFrom,null);f.live.enabled=true;
 const running=f.restart();assert.equal(running.active(),false);f.advance(60000);
 await running.tick();assert.deepEqual(f.states(),[['payment_receipt','held']]);assert.equal(f.sent.length,0);
 f.live.deliveryFrom=now;assert.equal(f.restart().active(),false);assert.equal(f.restart().status().deliveryFrom,now+60000);
});
test('missing, early or malformed handover keeps receipt delivery off while intake continues',async()=>{
 for(const deliveryFrom of [0,now-1000,now+1,NaN]){
  const f=fixture('live',{live:{start:now,deliveryFrom}});f.sub.cancel_at_period_end=true;f.event('invoice.paid');
  await f.service.tick();assert.equal(f.service.active(),false);assert.deepEqual(f.states(),[['payment_receipt','pending']]);assert.equal(f.sent.length,0);
 }
});
test('actual payment before sender handover cannot be replayed by a later event',async()=>{
 const f=fixture('live',{live:{start:now-10000,deliveryFrom:now}});f.invoice.status='paid';f.invoice.status_transitions.paid_at=N-1;f.sub.cancel_at_period_end=true;f.event('invoice.paid');
 await f.service.tick();assert.equal(f.sent.length,0);assert.deepEqual(f.states(),[['payment_receipt','skipped']]);
});
test('opt-in Stripe login with verified invoice uses GET only and sends once across restart',async()=>{
 const f=fixture('live',{live:{portalLogin:true},customerPortal:async()=>{throw Error('Unexpected session creation')}});
 enable(f,'payment_failed');f.sub.cancel_at_period_end=true;f.invoice.attempt_count=1;f.event('invoice.payment_failed');await f.service.tick();
 f.event('invoice.payment_failed');await f.restart().tick();assert.equal(f.sent.length,1);
 assert.ok(f.sent[0].body.includes(f.live.portal));assert.ok(f.sent[0].body.includes(f.invoice.hosted_invoice_url));assert.doesNotMatch(f.sent[0].body,/session\?|secret=/);
});
test('login route blocks invalid portal, customer mismatch, paid invoice and untrusted invoice link',async()=>{
 for(const change of [f=>f.live.portal='https://example.invalid/p/login/Bad',f=>f.customer.email='wrong@example.invalid',f=>f.invoice.status='paid',f=>f.invoice.hosted_invoice_url='https://example.invalid/i/Bad']){
  const f=fixture('live',{live:{portalLogin:true}});enable(f,'payment_failed');f.sub.cancel_at_period_end=true;f.invoice.attempt_count=1;change(f);f.event('invoice.payment_failed');await f.service.tick();assert.equal(f.sent.length,0);assert.deepEqual(f.states(),[['payment_failed','skipped']]);
 }
});
test('receipt-only handover holds other active notices without blocking receipts',async()=>{
 const f=fixture('live',{live:{deliveryTypes:['payment_receipt']}});f.event('invoice.finalized');await f.service.tick();
 assert.deepEqual(f.states(),[['invoice_request','held'],['subscription_renewal','held']]);assert.equal(f.sent.length,0);
 f.invoice.status='paid';f.event('invoice.paid');await f.service.tick();assert.equal(f.sent.length,1);
 assert.equal(f.db.prepare("SELECT count(*) n FROM billing_notice_jobs WHERE state='held'").get().n,2);
});
test('empty and unknown delivery scopes fail closed without blocking intake',async()=>{
 for(const deliveryTypes of [[],['unknown'],['payment_receipt','unknown']]){
  const f=fixture('live',{live:{deliveryTypes}});f.sub.cancel_at_period_end=true;f.event('invoice.finalized');await f.service.tick();
  assert.equal(f.service.status().intakeReady,true);assert.equal(f.service.active(),false);assert.equal(f.sent.length,0);
 }
});
