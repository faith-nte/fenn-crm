import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {billingService,migrateBilling} from './stripe-billing.mjs';
import {billingCalendar} from './billing-calendar.mjs';

function fixture(kind='invoice'){
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE contacts(id TEXT PRIMARY KEY,name TEXT,email TEXT);INSERT INTO contacts VALUES('c','Demo','demo@example.com')");
  migrateBilling(db);
  const config={mode:'test',configured:true,webhookConfigured:true};
  const f={db,at:Date.parse('2027-03-29T07:59:00Z'),ok:true,posts:[],notices:[],existing:[]};
  const request=async(method,path,body,key)=>{
    if(method==='POST'){
      assert.ok(key);
      f.posts.push({path,body});
      f.onPost?.(path);
      if(f.fail===path)throw Error('Lost response');
    }
    const customer={id:'cus_1',email:'demo@example.com',invoice_settings:{default_payment_method:'pm_1'}};
    switch(path){
      case '/account':return {id:'acct_1'};
      case '/customers':return {data:[customer]};
      case '/customers/cus_1':return customer;
      case '/subscription_schedules':return {data:[]};
      case '/subscriptions':return method==='GET'?{data:f.existing}:{id:'sub_1',status:'active',customer:'cus_1'};
      case '/subscriptions/sub_1':return {status:'active'};
      case '/prices':return {id:'price_1'};
      case '/invoices':return {id:'in_1'};
      case '/invoiceitems':return {id:'ii_1'};
      case '/invoices/in_1/finalize':case '/invoices/in_1':return {status:'open'};
      default:throw Error('Unexpected '+path);
    }
  };
  f.billing=billingService(db,{config,request});
  f.make=()=>billingCalendar(db,{config,request,billing:f.billing,now:()=>f.at,enabled:true,chargeEnabled:true,
    allowed:()=>f.ok,notices:{captureAction:r=>f.notices.push(r.id)}});
  f.cal=f.make();
  f.draft={id:'r',kind,contactId:'c',amountMinor:500,description:'Example',period:'month',daysDue:14};
  f.billing.draft(f.draft);
  f.p={id:'r',operation:'schedule',confirmation:'schedule',email:'demo@example.com',revision:0,due:f.at+60000};
  return f;
}

test('future invoice survives restart, respects edits and dispatches once',async()=>{
  const f=fixture();
  await f.cal.change(f.p);
  await assert.rejects(f.billing.action('r','prepare','prepare'),/calendar/);
  await f.cal.change({...f.p,revision:1,due:f.at+120000});
  await assert.rejects(f.cal.change({...f.p,revision:1}),/changed/);
  f.at+=60000;
  await f.cal.tick();
  assert.equal(f.posts.length,0);
  f.at+=60000;
  await Promise.all([f.make().tick(),f.cal.tick()]);
  assert.deepEqual(f.notices,['r']);
  assert.equal(f.posts[0].body.days_until_due,14);
  assert.equal(f.posts[0].body.auto_advance,false);
  assert.equal(f.posts.length,3);
});
test('cancel prevents execution and manual submission',async()=>{
  const f=fixture();
  await f.cal.change(f.p);
  await f.cal.change({...f.p,operation:'cancel',confirmation:'cancel',revision:1});
  f.at+=60000;
  await f.cal.tick();
  await assert.rejects(f.billing.action('r','prepare','prepare'));
  assert.equal(f.posts.length,0);
});
test('now queues only one request and test recipients are restricted',async()=>{
  const f=fixture();
  f.db.exec("UPDATE contacts SET email='real@company.co.uk'");
  await assert.rejects(f.cal.change({...f.p,email:'real@company.co.uk'}),/synthetic/);
  f.db.exec("UPDATE contacts SET email='demo@example.com'");
  await f.cal.change({...f.p,operation:'now',confirmation:'now'});
  await f.cal.tick();
  await f.cal.tick();
  assert.deepEqual(f.notices,['r']);
});
test('consent changes, recipient changes and missed slots prevent billing',async()=>{
  for(const mutate of [f=>f.ok=false,f=>f.db.exec("UPDATE contacts SET email='other@example.com'"),f=>f.at+=3600000]){
    const f=fixture();
    await f.cal.change(f.p);
    mutate(f);
    f.at+=60000;
    await f.cal.tick();
    assert.equal(f.cal.list()[0].state,'review');
    assert.equal(f.posts.length,0);
  }
});
test('subscription needs authority and checks Stripe again at start',async()=>{
  const f=fixture('subscription');
  await assert.rejects(f.cal.change(f.p),/authorisation/);
  await f.cal.change({...f.p,authorised:true});
  f.existing=[{status:'active'}];
  f.at+=60000;
  await f.cal.tick();
  assert.equal(f.posts.length,0);
  assert.equal(f.cal.list()[0].state,'review');
});
test('authorised monthly subscription starts once and refreshes without checkout',async()=>{
  const f=fixture('subscription');
  await f.cal.change({...f.p,authorised:true});
  await f.cal.tick();
  assert.equal(f.posts.length,0);
  f.at+=60000;
  await Promise.all([f.cal.tick(),f.make().tick()]);
  assert.equal(f.posts.length,2);
  assert.equal(f.posts[0].body['recurring[interval]'],'month');
  assert.equal(f.posts[1].body.default_payment_method,'pm_1');
  assert.equal((await f.billing.action('r','refresh')).status,'active');
});
test('uncertain provider response goes to review without repeated writes',async()=>{
  const f=fixture('subscription');
  f.fail='/subscriptions';
  await f.cal.change({...f.p,authorised:true});
  f.at+=60000;
  await f.cal.tick();
  await f.make().tick();
  assert.equal(f.posts.length,2);
  assert.equal(f.cal.list()[0].state,'review');
});
test('invoice edits and duplicate prevention are atomic',async()=>{
  const f=fixture();
  await f.cal.change(f.p);
  const terms={amountMinor:1000,daysDue:7,description:'Revised'};
  await assert.rejects(f.cal.change({...f.p,revision:1,terms:{...terms,daysDue:0}}),/terms/);
  await f.cal.change({...f.p,revision:1,terms});
  f.billing.draft({...f.draft,...terms,id:'r2'});
  await assert.rejects(f.cal.change({...f.p,id:'r2'}),/duplicate/);
  f.at+=60000;
  await f.cal.tick();
  assert.equal(f.posts[0].body.days_until_due,7);
  assert.equal(f.posts[1].body.amount,1000);
});
test('a recovered processing claim stays held across restarts',async()=>{
  const f=fixture();
  await f.cal.change(f.p);
  f.db.exec("UPDATE billing_calendar SET state='processing'");
  f.at+=910000;
  await f.make().tick();
  await f.make().tick();
  assert.equal(f.cal.list()[0].state,'review');
  assert.deepEqual(f.posts,[]);
});
test('an expired worker cannot start a charge after price creation',async()=>{
  const f=fixture('subscription');
  await f.cal.change({...f.p,authorised:true});
  f.onPost=()=>{f.at+=910000};
  f.at+=60000;
  await f.cal.tick();
  assert.deepEqual(f.posts.map(p=>p.path),['/prices']);
  assert.equal(f.cal.list()[0].state,'review');
});
test('a competing Stripe subscription during price creation blocks the charge',async()=>{
  const f=fixture('subscription');
  await f.cal.change({...f.p,authorised:true});
  f.onPost=()=>{f.existing=[{status:'active'}]};
  f.at+=60000;
  await f.cal.tick();
  assert.deepEqual(f.posts.map(p=>p.path),['/prices']);
  assert.equal(f.cal.list()[0].state,'review');
});
test('suppression during invoice preparation blocks the remaining writes',async()=>{
  const f=fixture();
  await f.cal.change(f.p);
  f.at+=60000;
  f.onPost=()=>{f.ok=false};
  await f.cal.tick();
  assert.deepEqual(f.posts.map(p=>p.path),['/invoices']);
  assert.equal(f.cal.list()[0].state,'review');
  assert.deepEqual(f.notices,[]);
});
