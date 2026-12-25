import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {importContacts,openStore} from './store.mjs';
import {migrateGrowth} from './growth.mjs';
import {migratePreferences} from './communication-policy.mjs';
import {rehearseContacts} from './migration-contact-rehearsal.mjs';

test('contact-only scope preserves archives and requires exact evidence without opportunities',t=>{
 const dir=mkdtempSync(join(tmpdir(),'contacts-only-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=join(dir,'crm.sqlite'),input=join(dir,'data.json'),db=openStore(dir);
 migrateGrowth(db);migratePreferences(db);
 const f={global:false,email:false,textMessages:false,callsVoicemail:false,GBP:false,inboundCallsAndSMS:false};
 const contacts=['a','b'].map(id=>({id,locationId:'test',email:id+'@example.invalid',tags:[],
   notes:[],tasks:[],customFields:[],dnd:false,observedRestrictions:f}));
 contacts[0].notes=[{contactId:'a',id:'note'}];
 contacts[0].customFields=[{id:'f',value:['one']}];
 importContacts(db,contacts.slice(0,1),{expectedLocation:'test'});db.close();
 const digest=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
 const hash=digest(file);
 const src={scope:'contact-reconciliation-only',locationId:'test',contacts,dnd:{a:f,b:f},
 expectedMissing:['b'],lists:{group:{rule:'Tag Is not non-medical AND DND all Disabled',sourceIds:['a','b']}}};
 function run(){writeFileSync(input,JSON.stringify(src));return rehearseContacts(file,hash,input,digest(input))}
 const r=run();
 assert.equal(r.total,2);assert.equal(r.preserved.archivedNotes,1);
 assert.equal(r.preserved.archivedValues,1);assert.equal(r.replayWrites,0);
 assert.equal(r.sourceHistoryVerified,false);assert.equal(r.listResults[0].afterInsertHolds,1);
 src.opportunities=[];assert.throws(run);delete src.opportunities;
 src.expectedMissing=[];assert.throws(run);src.expectedMissing=['b'];
 src.dnd.a=null;assert.throws(run);
 assert.equal(digest(file),hash);
});
