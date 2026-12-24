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
