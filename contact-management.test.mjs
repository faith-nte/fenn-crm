import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore} from './store.mjs';
import {migrateGrowth} from './growth.mjs';
import {migrateBilling} from './stripe-billing.mjs';
import {migrateBillingNotifications} from './billing-notifications.mjs';
import {migrateOutbox} from './native-outbox.mjs';
import {migrateCrmAutomation} from './crm-automation.mjs';
import {migrateCampaigns} from './marketing-campaigns.mjs';
import {migratePreferences,communicationAllowed} from './communication-policy.mjs';
import {migrateGraphs} from './workflow-graphs.mjs';
import {migrateContacts,contactList,contactDetail,saveContact,archiveContact,listTags,tagAction} from './contact-management.mjs';
import {listConversations,markConversationRead} from './conversations.mjs';
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'fenn-contact-'));let db=openStore(dir);
 db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?)').run('legacy','ghl-legacy','Legacy QA','legacy@example.invalid','',JSON.stringify(['Legacy']),JSON.stringify({firstName:'Legacy',lastName:'QA',customFields:{source:'import'}}));
 const migrate=()=>{migrateGrowth(db);migrateBilling(db);migrateBillingNotifications(db);migrateOutbox(db);migrateCrmAutomation(db);migrateCampaigns(db);migratePreferences(db);migrateGraphs(db);migrateContacts(db)};migrate();
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
 const create=(name='Smart',more={})=>saveContact(db,{firstName:name,lastName:'QA',email:name.toLowerCase()+'@example.invalid',company:'Synthetic',customFields:{plan:'Webcare'},...more});
 return {get db(){return db},create,reopen(){db.close();db=openStore(dir);migrate()}};
}
test('migration preserves imports, contact fields, validation, duplicates and optimistic edits',t=>{
 const f=fixture(t);assert.equal(contactDetail(f.db,'legacy').customFields.source,'import');assert.equal(listTags(f.db)[0].name,'Legacy');
 const a=f.create();assert.equal(a.company,'Synthetic');assert.equal(contactList(f.db,{q:'webcare'}).total,1);
 assert.throws(()=>f.create('Duplicate',{email:'SMART@example.invalid'}),/Duplicate/);assert.throws(()=>f.create('Invalid',{email:'bad'}),/valid email/);
 const b=saveContact(f.db,{...a,firstName:'Updated'});assert.equal(b.name,'Updated QA');assert.throws(()=>saveContact(f.db,{...a,firstName:'stale'}),/refresh/);
 f.db.prepare('INSERT INTO stripe_billing_customers VALUES(?,?,?,?)').run('live','acct_qa',b.id,'cus_qa');
 assert.throws(()=>saveContact(f.db,{...b,email:'other@example.invalid'}),/Stripe/);
 f.reopen();assert.equal(contactDetail(f.db,b.id).name,'Updated QA');assert.equal(f.db.prepare('SELECT customer_id FROM stripe_billing_customers').get().customer_id,'cus_qa');
});
test('reusable tag relationships, bulk idempotency, rename saved list, native events and restart',t=>{
 const f=fixture(t),a=f.create(),b=f.create('Second');const tag=tagAction(f.db,{action:'create',name:'Webcare'});
 const change=(action)=>tagAction(f.db,{action,id:tag.id,contactIds:[a.id,b.id,a.id]});
 change('assign');change('assign');assert.equal(contactList(f.db,{tag:tag.id}).total,2);
 const events=()=>f.db.prepare("SELECT type,data FROM native_outbox WHERE type IN ('contact.tag_added','contact.tag_removed') ORDER BY rowid").all();
 assert.equal(events().length,2);assert.equal(JSON.parse(events()[0].data).tagId,tag.id);
 f.db.prepare("INSERT INTO marketing_lists VALUES('qa-list','QA','Webcare','','')").run();
 tagAction(f.db,{action:'rename',id:tag.id,name:'Webcare active'});assert.equal(events().length,2);assert.equal(contactList(f.db,{listId:'qa-list'}).total,2);
 change('remove');change('remove');assert.equal(events().length,4);assert.equal(contactList(f.db,{listId:'qa-list'}).total,0);
 f.reopen();assert.equal(events().length,4);assert.equal(listTags(f.db).find(x=>x.id===tag.id).count,0);
 f.db.prepare('UPDATE contacts SET tags=? WHERE id=?').run(JSON.stringify(['Webcare']),a.id);assert.equal(contactList(f.db,{tag:tag.id}).total,1);assert.equal(events().length,5);
});
test('archive is reversible, suppresses delivery and preserves profile and canonical conversation read state',t=>{
 const f=fixture(t),a=f.create();f.db.prepare("INSERT INTO conversations VALUES('thread-qa',?)").run(a.id);
 const msg=f.db.prepare("INSERT INTO conversation_messages VALUES(?,'thread-qa',?,'email','inbound','delivered','Synthetic','Hello','text/plain','[]')");
 msg.run('msg-a',100);msg.run('msg-b',200);
 assert.equal(contactDetail(f.db,a.id).threads[0].unread,2);markConversationRead(f.db,{conversationId:'thread-qa',messageId:'msg-b'});markConversationRead(f.db,{conversationId:'thread-qa',messageId:'msg-a'});
 assert.equal(listConversations(f.db,'',a.id,0).threads[0].unread,0);assert.equal(contactDetail(f.db,a.id).threads[0].unread,0);
 msg.run('msg-c',300);assert.equal(contactDetail(f.db,a.id).threads[0].unread,1);
 assert.throws(()=>archiveContact(f.db,{id:a.id,revision:a.revision,action:'archive',confirmation:'wrong'}));
 const archived=archiveContact(f.db,{id:a.id,revision:a.revision,action:'archive',confirmation:'ARCHIVE'});
 assert.equal(contactList(f.db,{q:'Smart'}).total,0);assert.equal(contactList(f.db,{archived:true}).total,1);assert.equal(communicationAllowed(f.db,a.id,'email'),false);
 f.reopen();assert.equal(contactDetail(f.db,a.id).threads[0].id,'thread-qa');assert.equal(contactDetail(f.db,a.id).threads[0].unread,1);
 archiveContact(f.db,{id:a.id,revision:archived.revision,action:'restore',confirmation:'RESTORE'});assert.equal(contactList(f.db,{q:'Smart'}).total,1);
});

test('multi-tag saves and bulk edits are atomic and preserve concurrent tag additions',t=>{
 const f=fixture(t);
 const tags=['First','Second','Third'].map(name=>tagAction(f.db,{action:'create',name}).id);
 const a=f.create('Alpha',{addTags:tags.slice(0,2)}),b=f.create('Beta');
 assert.deepEqual(new Set(a.tags),new Set(['First','Second']));
 const bulk=(action,tagIds,contactIds=[a.id,b.id])=>tagAction(f.db,{action,tagIds,contactIds});
 assert.throws(()=>bulk('assign',tags,[b.id,'missing']),/not found/);
 assert.deepEqual(contactDetail(f.db,b.id).tags,[]);
 bulk('assign',tags);
 const after=saveContact(f.db,{...a,removeTags:tags.slice(0,2),customFields:{city:'Test'}});
 assert.deepEqual(after.tags,['Third']);
 assert.throws(()=>saveContact(f.db,{...after,firstName:'Rejected',addTags:['invalid']}),/not found/);
 assert.equal(contactDetail(f.db,a.id).firstName,'Alpha');
 bulk('remove',tags);
 assert.equal(contactDetail(f.db,b.id).tags.length,0);
 const events=f.db.prepare("SELECT type FROM native_outbox WHERE type IN ('contact.tag_added','contact.tag_removed')").all();
 assert.equal(events.length,12);
 f.reopen();
 assert.equal(contactDetail(f.db,a.id).tags.length,0);
});
test('contact email changes invalidate old marketing permission without removing withdrawals',t=>{
 const f=fixture(t),a=f.create();
 const grant=f.db.prepare('INSERT INTO marketing_permissions VALUES(?,?,?,?)');
 grant.run(a.id,1,'Synthetic permission',Date.now());
 assert.equal(contactDetail(f.db,a.id).marketingAllowed,true);
 const next=saveContact(f.db,{...a,email:'updated@example.invalid'});
 assert.equal(contactDetail(f.db,a.id).marketingAllowed,false);
 assert.equal(contactDetail(f.db,a.id).marketingConsent,null);
 grant.run(a.id,0,'Synthetic opt out',Date.now());
 saveContact(f.db,{...next,email:'changed@example.invalid'});
 assert.equal(contactDetail(f.db,a.id).marketingConsent.permitted,0);
});
test('tag and Smart List filters page consistently and support combined search',t=>{
 const f=fixture(t),tag=tagAction(f.db,{action:'create',name:'Testers'});
 f.db.exec("INSERT INTO marketing_lists VALUES('qa','QA','Testers','','page')");
 for(let i=0;i<51;i++)f.create('Page'+i,{addTags:[tag.id]});
 const filter={listId:'qa',tag:tag.id};
 const a=contactList(f.db,filter),b=contactList(f.db,{...filter,offset:50});
 assert.equal(a.total,51);
 assert.equal(a.contacts.length,50);
 assert.equal(b.contacts.length,1);
 assert.equal(contactList(f.db,{...filter,q:'page50'}).total,1);
 assert.equal(new Set([...a.contacts,...b.contacts].map(c=>c.id)).size,51);
});

import {smartLists,campaignAction} from './marketing-campaigns.mjs';
import {recordMarketingPermission} from './growth.mjs';
import {setPreferences} from './communication-policy.mjs';
const rule=(field,value,op='is',key='')=>({field,value,op,key});
const all=(...rules)=>({join:'all',rules});
const any=(...rules)=>({join:'any',rules});
test('Smart Lists use shared nested filters, survive restart, edit, copy and delete without messaging',t=>{
 const f=fixture(t),c=f.create(),post=a=>campaignAction(f.db,a);
 const tree=all(rule('company','synth','contains'),any(rule('tag','Legacy'),rule('custom','webcare','is','plan')),rule('created','2000-01-01','after'));
 const a=post({action:'listSave',name:'Plans',tree});
 f.reopen();
 assert.equal(smartLists(f.db)[0].count,1);
 assert.equal(contactList(f.db,{listId:a.id}).contacts[0].id,c.id);
 assert.equal(post({action:'listPreview',tree}).eligible,0);
 recordMarketingPermission(f.db,c.id,true,'Synthetic');
 assert.equal(post({action:'preview',listIds:[a.id]}).eligible.length,1);
 setPreferences(f.db,c.id,{global:false,email:true,sms:false});
 assert.equal(post({action:'listPreview',tree}).eligible,0);
 assert.equal(post({action:'preview',listIds:[a.id]}).eligible.length,0);
 const b=post({action:'listSave',name:'Renamed',tree,...a});
 assert.throws(()=>post({action:'listDelete',...a}),/changed/);
 const copy=post({action:'listSave',name:'Copy',tree});
 assert.notEqual(copy.id,a.id);
 post({action:'listDelete',...b});
 assert.equal(smartLists(f.db).length,1);
 assert.equal(f.db.prepare('SELECT count(*) n FROM marketing_dispatch').get().n,0);
 assert.equal(f.db.prepare('PRAGMA foreign_key_check').all().length,0);
});
test('List preview pages members, refuses unbounded queries and does not infer creation dates',t=>{
 const f=fixture(t);
 for(let i=0;i<23;i++)f.create('Name'+i);
 const preview=(tree,offset=0)=>campaignAction(f.db,{action:'listPreview',tree,offset});
 const tree=all(rule('created','1999-01-01','after'),rule('name','QA','contains'));
 assert.equal(preview(tree).rows.length,20);
 assert.equal(preview(tree,20).rows.length,3);
 for(const bad of [all(),all(all(all(all(all(tree))))),rule('archive','private'),rule('created','2025-02-29','on'),rule('custom','x')])
  assert.throws(()=>preview(bad));
});
test('Active subscription, appointment and message changes are reflected immediately',t=>{
 const f=fixture(t),c=f.create(),db=f.db;
 db.prepare("INSERT INTO payment_subscriptions VALUES('p',?,'c','stripe','sub','active','Webcare','gbp',1500,'month',1,NULL,0,1)").run(c.id);
 db.prepare("INSERT INTO conversations VALUES('conv',?)").run(c.id);
 db.prepare("INSERT INTO conversation_messages VALUES('m','conv',?,'TYPE_EMAIL','inbound','sent','','','text/plain','[]')").run(Date.now());
 db.prepare("INSERT INTO bookings VALUES('bk',?,'','','',1,2,0,2,'confirmed','test',1)").run(c.id);
 const tree=all(rule('subscription','active'),rule('product','Webcare'),rule('direction','inbound'),rule('channel','TYPE_EMAIL'),rule('appointment','confirmed'));
 const n=()=>campaignAction(db,{action:'listPreview',tree}).total;
 assert.equal(n(),1);db.exec("UPDATE payment_subscriptions SET active_snapshot=0");assert.equal(n(),0);
});

import {importContacts} from './store.mjs';
test('HighLevel rehearsal preserves source identities, DND and marketing restrictions across repeat imports',t=>{
 const f=fixture(t),db=f.db;
 const source=[{id:'qa1',email:'qa1@example.invalid',tags:[]},{id:'qa2',dnd:true,tags:[]},
  {id:'qa3',tags:['non-medical']},{id:'qa4',tags:['trade-leads','week_3_6'],dndSettings:{Email:{status:'active'}}}];
 const count=()=>db.prepare('SELECT count(*) n FROM contacts').get().n;
 const before=count();
 assert.equal(importContacts(db,source).added,4);
 assert.equal(importContacts(db,source).added,0);
 assert.equal(count(),before+4);
 assert.throws(()=>importContacts(db,[source[0],source[0]]),/duplicate/);
 const preview=tree=>campaignAction(db,{action:'listPreview',tree});
 const group=all(rule('tag','non-medical','is not'),rule('globalDnd','disabled'));
 assert.equal(preview(group).total,3);
 assert.equal(preview(group).eligible,0);
 assert.equal(preview(all(rule('tag','week_3_6'))).total,1);
 const id=db.prepare("SELECT id FROM contacts WHERE source_id='qa4'").get().id;
 recordMarketingPermission(db,id,true,'Synthetic QA');
 assert.equal(preview(all(rule('tag','trade-leads'))).eligible,0);
 assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
 assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});
