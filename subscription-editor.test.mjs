import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateBilling} from './stripe-billing.mjs';
import {migrateSubscriptionEditor,subscriptionEditorService} from './subscription-editor.mjs';
function setup({mode='test',imported=false,accountId=imported?'acct_1RbIZoGPQyZSMzzW':'acct_Test',configured=true}={}) {
 const db=new DatabaseSync(':memory:');db.exec(`CREATE TABLE contacts(id TEXT PRIMARY KEY,name TEXT,email TEXT);
 INSERT INTO contacts VALUES('contact','QA','qa@example.invalid');
 CREATE TABLE payment_subscriptions(provider_id TEXT,contact_id TEXT,customer TEXT,product TEXT,currency TEXT,amount_minor INTEGER,interval TEXT,interval_count INTEGER,status TEXT,period_end TEXT,ends_at_period INTEGER,provider TEXT,active_snapshot INTEGER);
 INSERT INTO payment_subscriptions VALUES('sub_Imported','contact','QA','Old Plan','GBP',1500,'month',1,'active','2027-01-23T00:00:00Z',0,'stripe',1);`);
 migrateBilling(db);migrateSubscriptionEditor(db);
 db.prepare(`INSERT INTO stripe_billing_records(id,contact_id,kind,mode,description,amount_minor,currency,period,status,account_id,customer_id,provider_id,subscription_id,created_at,updated_at)
 VALUES('managed','contact','subscription',?,'Old Plan',1500,'gbp','month','active',?,'cus_QA','cs_test_QA','sub_Managed',0,0)`).run(mode,accountId);
 const providerId=imported?'sub_Imported':'sub_Managed';
 const clock=()=>Date.parse('2026-12-23T12:00:00Z');
 const end=Math.floor(Date.parse('2027-01-23T00:00:00Z')/1000);
 let stripe={id:providerId,livemode:mode==='live',customer:'cus_QA',status:'active',description:'Old Plan',billing_cycle_anchor:100,cancel_at:null,cancel_at_period_end:false,schedule:null,pending_update:null,trial_end:null,pause_collection:null,
  items:{has_more:false,data:[{id:'si_QA',quantity:1,current_period_end:end,price:{id:'price_Old',currency:'gbp',billing_scheme:'per_unit',unit_amount:1500,tax_behavior:'exclusive',product:'prod_QA',recurring:{interval:'month',interval_count:1,usage_type:'licensed'}}}]}};
 let customer={id:'cus_QA',email:'qa@example.invalid'}, remoteAccount=accountId, priceData;
 const calls=[];
 async function request(method,path,fields={},idem) {
  calls.push({method,path,fields,idem});
  if(path==='/account')return {id:remoteAccount};
  if(path==='/customers/cus_QA')return structuredClone(customer);
  if(method==='GET'&&path==='/subscriptions/'+providerId)return structuredClone(stripe);
  if(method==='POST'&&path==='/prices'){
    assert.ok(idem);priceData=fields;return {id:'price_New'};
  }
  if(method==='POST'&&path==='/subscriptions/'+providerId){
    assert.ok(idem);
    if(fields['items[0][id]']){
      assert.equal(fields['items[0][id]'],'si_QA');
      stripe.items.data[0].quantity=fields['items[0][quantity]'];
      if(fields['items[0][price]']==='price_New'){
        stripe.items.data[0].price.id='price_New';stripe.items.data[0].price.unit_amount=priceData.unit_amount;
      }
    }
    if(fields.description!==undefined)stripe.description=fields.description;
    if(fields.cancel_at_period_end!==undefined){stripe.cancel_at_period_end=fields.cancel_at_period_end;stripe.cancel_at=fields.cancel_at_period_end?end:null;}
    return structuredClone(stripe);
  }
  throw new Error('Unexpected route '+method+' '+path);
 }
 const svc=subscriptionEditorService(db,{config:{mode,configured,subscriptionWrites:true},request,clock});
 const base={source:imported?'imported':'managed',id:imported?'sub_Imported':'managed',description:'Updated Plan',unitAmount:2400,quantity:2,interval:'month',intervalCount:1,endsAtPeriod:false};
 return {db,svc,base,calls,get stripe(){return stripe},set remoteAccount(v){remoteAccount=v},set customer(v){customer=v}};
}
const posts=x=>x.calls.filter(c=>c.method==='POST');
test('managed inspect + review are read-only; apply changes same subscription item, quantity and price; idempotent replay',async()=>{
 const x=setup(); const view=await x.svc.inspect('managed','managed');assert.equal(view.editable,true);assert.equal(view.unitAmount,1500);
 const plan=await x.svc.preview(x.base);assert.equal(plan.after.amountMinor,4800);assert.equal(posts(x).length,0);
 const result=await x.svc.apply({token:plan.token,confirmation:'apply'});assert.equal(result.subscription.amountMinor,4800);
 assert.equal(result.subscription.description,'Updated Plan');assert.equal(x.stripe.items.data[0].id,'si_QA');
 const [price,sub]=posts(x);assert.equal(price.fields.product,'prod_QA');assert.equal(price.fields.tax_behavior,'exclusive');
 assert.equal(sub.fields.proration_behavior,'none');assert.equal(sub.fields.billing_cycle_anchor,'unchanged');assert.equal(sub.fields['items[0][quantity]'],2);
 await x.svc.apply({token:plan.token,confirmation:'apply'});assert.equal(posts(x).length,2);
 assert.equal(x.db.prepare('SELECT amount_minor FROM stripe_billing_records').get().amount_minor,4800);
 assert.equal(x.db.prepare('SELECT status FROM stripe_subscription_editor_audit').get().status,'applied');x.db.close();
});
test('imported live snapshot while sandbox: no network and working dashboard fallback',async()=>{
 const x=setup();const view=await x.svc.inspect('imported','sub_Imported');assert.equal(view.editable,false);assert.equal(view.verified,false);
 assert.match(view.reason,/LIVE/);assert.match(view.dashboardUrl,/acct_1RbIZoGPQyZSMzzW\/subscriptions\/sub_Imported$/);assert.equal(x.calls.length,0);
 await assert.rejects(x.svc.preview({...x.base,source:'imported',id:'sub_Imported'}),/correct Stripe live/);assert.equal(posts(x).length,0);x.db.close();
});
test('verified imported update keeps original snapshot and overlays actual data',async()=>{
 const x=setup({mode:'live',imported:true});
 const plan=await x.svc.preview(x.base);await x.svc.apply({token:plan.token,confirmation:'apply'});
 assert.equal(x.db.prepare('SELECT amount_minor FROM payment_subscriptions').get().amount_minor,1500);
 const result=x.svc.overlayImported({subscriptions:[{provider:'stripe',providerId:'sub_Imported',amountMinor:1500}]});
 assert.equal(result.subscriptions[0].amountMinor,4800);assert.equal(result.subscriptions[0].product,'Updated Plan');x.db.close();
});
test('schedule cancellation at renewal does not create price or item',async()=>{
 const x=setup();const plan=await x.svc.preview({...x.base,description:'Old Plan',unitAmount:1500,quantity:1,endsAtPeriod:true});
 const updated=await x.svc.apply({token:plan.token,confirmation:'apply'});assert.equal(updated.subscription.endsAtPeriod,true);
 assert.equal(posts(x).length,1);assert.deepEqual(posts(x)[0].fields,{proration_behavior:'none',billing_cycle_anchor:'unchanged',cancel_at_period_end:true});x.db.close();
});
test('frequency change blocked with no writes',async()=>{const x=setup();await assert.rejects(x.svc.preview({...x.base,interval:'year'}),/frequency changes/);assert.equal(posts(x).length,0);x.db.close()});
test('bad customer mapping and account mismatch fail closed',async()=>{const x=setup();x.customer={id:'cus_QA',email:'other@example.invalid'};await assert.rejects(x.svc.preview(x.base),/email does not match/);x.remoteAccount='acct_Wrong';await assert.rejects(x.svc.preview(x.base),/account mismatch/);assert.equal(posts(x).length,0);x.db.close()});
test('invalid quantity and amount blocked before mutation',async()=>{const x=setup();await assert.rejects(x.svc.preview({...x.base,quantity:0}),/Quantity/);await assert.rejects(x.svc.preview({...x.base,unitAmount:49}),/unit price/);assert.equal(posts(x).length,0);x.db.close()});
test('explicit apply confirmation required, stale preview blocked',async()=>{const x=setup();const p=await x.svc.preview(x.base);await assert.rejects(x.svc.apply({token:p.token}),/confirm/);x.stripe.items.data[0].quantity=3;await assert.rejects(x.svc.apply({token:p.token,confirmation:'apply'}),/changed since review/);assert.equal(posts(x).length,0);x.db.close()});
test('multi-item, scheduled, past due and free subscription blocked',async()=>{const x=setup();x.stripe.schedule='sub_sched_QA';await assert.rejects(x.svc.preview(x.base),/unscheduled/);x.stripe.schedule=null;x.stripe.status='past_due';await assert.rejects(x.svc.preview(x.base),/active/);x.stripe.status='active';x.stripe.items.data[0].price.unit_amount=0;await assert.rejects(x.svc.preview(x.base),/unsupported pricing/);x.stripe.items.data[0].price.unit_amount=1500;x.stripe.items.data.push({...x.stripe.items.data[0]});await assert.rejects(x.svc.preview(x.base),/Multi-item/);assert.equal(posts(x).length,0);x.db.close()});
test('unknown record and disconnected mode are rejected',async()=>{const x=setup({configured:false});assert.equal((await x.svc.inspect('managed','managed')).editable,false);await assert.rejects(x.svc.preview({...x.base,id:'unknown'}),/not found/);await assert.rejects(x.svc.preview(x.base),/Connect/);assert.equal(x.calls.length,0);x.db.close()});
test('imported webhook reconciles verified current Stripe details without altering snapshot',async()=>{const x=setup({mode:'live',imported:true});x.stripe.description='Stripe Changed';x.stripe.items.data[0].price.unit_amount=2000;await x.svc.reconcileImported('sub_Imported','acct_1RbIZoGPQyZSMzzW');const p=x.svc.overlayImported({subscriptions:[{provider:'stripe',providerId:'sub_Imported',amountMinor:1500}]});assert.equal(p.subscriptions[0].amountMinor,2000);assert.equal(p.subscriptions[0].product,'Stripe Changed');assert.equal(posts(x).length,0);x.db.close()});
test('read-only account cannot preview or mutate a subscription even when Stripe is connected',async()=>{
 const x=setup(),svc=subscriptionEditorService(x.db,{config:{mode:'test',configured:true,subscriptionWrites:false},request:async(method,path)=>{
   assert.equal(method,'GET');
   if(path==='/account')return {id:'acct_Test'};
   if(path==='/customers/cus_QA')return {id:'cus_QA',email:'qa@example.invalid'};
   if(path==='/subscriptions/sub_Managed')return structuredClone(x.stripe);
   throw new Error('unexpected');
 },clock:()=>Date.parse('2026-12-23T12:00:00Z')});
 const view=await svc.inspect('managed','managed');assert.equal(view.verified,true);assert.equal(view.editable,false);assert.match(view.reason,/write access/);
 await assert.rejects(svc.preview(x.base),/write access/);x.db.close();
});
