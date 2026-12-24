import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
import {migrateMarketingAutomation,triggerDefinitions,templates,renderTemplate,templateVersion,sampleContext} from './marketing-automation.mjs';
import {definitions,saveDefinition,definitionAction} from './automation-definitions.mjs';
test('actual Automation UI searches, selects, creates, tests, duplicates and archives using the database APIs',async()=>{
 const db=new DatabaseSync(':memory:');migrateMarketingAutomation(db);
 const source=readFileSync('public/admin.js','utf8'),html=readFileSync('public/admin.html','utf8'),css=readFileSync('public/styles.css','utf8');
 const ids=[...html.matchAll(/id="([^"]+)"/g)].map(m=>m[1]);assert.equal(new Set(ids).size,ids.length);assert.match(css,/@media\(max-width:700px\)\{\.automation-filters/);
 class Element{
  constructor(tag){this.tagName=tag;this.children=[];this.value='';this.hidden=false;this.dataset={};this.textContent='';this.attrs={}}
  append(...children){this.children.push(...children)} replaceChildren(...children){this.children=children} focus(){} reset(){} querySelectorAll(){return buttons} setAttribute(k,v){this.attrs[k]=v}
 }
 const nodes=new Map(ids.map(id=>[id,new Element('div')])),el=id=>nodes.get(id),buttons=['duplicate','test','activate','pause','archive'].map(operation=>{const b=new Element('button');b.dataset.automationOperation=operation;return b});
 el('automation-filter').value='current';el('automation-editor').hidden=true;
 const api=async(path,data)=>{
  if(path==='marketing/templates')return {templates:templates(db)};
  if(path==='automation/definitions')return data?saveDefinition(db,data,triggerDefinitions):definitions(db,triggerDefinitions);
  if(path==='automation/action')return definitionAction(db,data,{render:id=>renderTemplate(templateVersion(db,id),sampleContext)});
  throw Error(path);
 };
 await runInNewContext(source.slice(source.indexOf('async function automationPage(){'))+'\nautomationPage()',{
  el,api,document:{createElement:tag=>new Element(tag)},Option:class{constructor(label,value){this.label=label;this.value=value}},
  marketingNode:(tag,value,cls)=>Object.assign(new Element(tag),{textContent:value??'',className:cls}),status:(id,message)=>{el(id).textContent=message},
  refreshBillingNotices:async()=>{},historyView:async()=>{},confirm:()=>true
 });
 assert.equal(el('automation-count').textContent,'10 of 10');
 el('automation-search').value='renewal receipt';el('automation-search').oninput();assert.equal(el('automation-count').textContent,'1 of 10');
 const option=el('automation-select').children[1];el('automation-select').value=option.value;el('automation-select').onchange();assert.equal(el('automation-heading').textContent,'Renewal receipt');assert.equal(el('automation-fields').disabled,true);
 el('automation-new').onclick();el('automation-name').value='Fixture workflow';el('automation-template').value='builtin-invoice_request';el('automation-timing').value='delayed';el('automation-delay').value='2';el('automation-form').oninput();el('automation-form').onsubmit({preventDefault(){}});
 await new Promise(r=>setImmediate(r));assert.equal(el('automation-editor-status').textContent,'Draft');
 await buttons.find(b=>b.dataset.automationOperation==='test').onclick();assert.match(el('automation-test-outcome').textContent,/Delay: 2 minutes.*No message sent/);
 await buttons.find(b=>b.dataset.automationOperation==='duplicate').onclick();assert.match(el('automation-heading').textContent,/copy/);assert.equal(el('automation-editor-status').textContent,'Draft');
 await buttons.find(b=>b.dataset.automationOperation==='archive').onclick();assert.match(el('automation-editor-status').textContent,/Archived/);
 assert.equal(definitions(db,triggerDefinitions).definitions.length,12);assert.equal(el('automation-count').textContent,'12 of 12');
});
