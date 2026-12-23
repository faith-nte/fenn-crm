import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateMarketingAutomation,triggerDefinitions,chooseTemplate,saveTemplate,templateVersion,renderTemplate,sampleContext,automationHistory} from './marketing-automation.mjs';
import {definitions,saveDefinition,definitionAction,legacyId,jobDefinition} from './automation-definitions.mjs';
const fixture=()=>{const db=new DatabaseSync(':memory:');migrateMarketingAutomation(db);return db};
const config={name:'Custom reminder',description:'A custom billing event',trigger:'invoice_request',action:'send_email',templateId:'builtin-invoice_request',conditionKind:'any',minAmount:0,delaySeconds:120};
const create=(db,changes={})=>saveDefinition(db,{...config,...changes},triggerDefinitions);
const operate=(db,d,operation)=>definitionAction(db,{id:d.id,expectedRevision:d.revision,operation},{at:1000,render:id=>renderTemplate(templateVersion(db,id),sampleContext)});
const original=(db,trigger='invoice_request')=>definitions(db,triggerDefinitions).definitions.find(d=>d.id===legacyId(trigger));
test('legacy migration preserves changed configurations, enabled state and existing definitions',()=>{
 const db=fixture();db.exec('DROP TABLE automation_definitions');db.prepare("UPDATE native_workflows SET enabled=0,condition_kind='invoice',min_amount=345,template_id='builtin-payment_receipt' WHERE trigger='invoice_request'").run();
 migrateMarketingAutomation(db);const d=original(db);assert.equal(d.status,'paused');assert.equal(d.min_amount,345);assert.equal(d.template_id,'builtin-payment_receipt');assert.equal(d.condition_kind,'invoice');
 const newDraft=create(db);migrateMarketingAutomation(db);assert.equal(definitions(db,triggerDefinitions).definitions.length,11);assert.equal(original(db).status,'paused');assert.equal(newDraft.status,'draft');
});
test('create, edit, duplicate, activate, pause, archive and stale revision guards',()=>{
 const db=fixture();let d=create(db,{status:'active'});assert.equal(d.status,'draft');assert.equal(chooseTemplate(db,'invoice_request').automationId,legacyId('invoice_request'));
 assert.throws(()=>operate(db,d,'activate'),/Pause the active/);
 const legacy=operate(db,original(db),'pause');d=saveDefinition(db,{...config,id:d.id,expectedRevision:d.revision,name:'Changed'},triggerDefinitions);
 assert.throws(()=>operate(db,{...d,revision:1},'activate'),/changed/);
 const duplicate=operate(db,d,'duplicate');assert.equal(duplicate.status,'draft');assert.equal(duplicate.delay_seconds,120);assert.notEqual(duplicate.id,d.id);
 d=operate(db,d,'activate');assert.equal(chooseTemplate(db,'invoice_request').automationId,d.id);
 assert.throws(()=>saveDefinition(db,{...config,id:d.id,expectedRevision:d.revision},triggerDefinitions),/Pause/);
 const job={automation_id:d.id,automation_activation:d.activation,type:d.trigger};assert(jobDefinition(db,job));
 d=operate(db,d,'pause');assert.equal(jobDefinition(db,job),null);d=operate(db,d,'activate');assert.equal(jobDefinition(db,job),null);
 d=operate(db,d,'archive');assert.equal(chooseTemplate(db,'invoice_request'),null);assert.equal(operate(db,d,'duplicate').status,'draft');
 assert.throws(()=>operate(db,d,'activate'),/Archived/);assert.equal(legacy.status,'paused');assert(automationHistory(db).some(r=>r.state==='definition_archived'));
});
test('synthetic test shows actual template rendering and conditions without queue or transport; SMS fails closed',()=>{
 const db=fixture();const d=create(db,{minAmount:20000});const result=operate(db,d,'test');assert.equal(result.simulated,true);assert.equal(result.conditionMet,false);assert.match(result.preview.body,/Secure payment link/);assert.equal(result.delaySeconds,120);
 const sms=create(db,{action:'send_sms',templateId:null});assert.equal(sms.template_id,null);assert.equal(operate(db,sms,'test').preview,null);assert.throws(()=>operate(db,sms,'activate'),/SMS delivery is not configured/);
 assert(!db.prepare("SELECT name FROM sqlite_master WHERE name='billing_notice_jobs'").get());
});
test('invalid conditions and nontransactional templates rejected',()=>{
 const db=fixture();const t=saveTemplate(db,{name:'Campaign',kind:'marketing',subject:'Sale',body:'Sale'});
 for(const changes of [{templateId:t.id},{delaySeconds:-1},{delaySeconds:604801},{delaySeconds:1},{minAmount:-1},{trigger:'unknown'},{name:''}])assert.throws(()=>create(db,changes));
});
