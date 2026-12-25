import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const source=readFileSync(new URL('./public/admin.js',import.meta.url),'utf8');
const page=source.slice(source.indexOf('async function stripeBillingPage()'),source.indexOf('// Existing subscription editor'));
async function render(kind='invoice',edit=false){
  class Element {
    children=[];
    append(...a){this.children.push(...a)}
    prepend(...a){this.children.unshift(...a)}
    after(a){elements.agenda=a}
    addEventListener(){}
    replaceChildren(...a){this.children=a}
    add(a){this.append(a)}
    get options(){return this.children}
  }
  const elements={}, el=id=>elements[id]??=new Element();
  el('billing-filter').value='all';
  const row={id:'draft',contact_email:'owner@example.com',contact_name:'Owner',kind,mode:'test',
    status:'local_draft',description:'Service',amount_minor:1200,period:'month',days_due:7};
  const calls=[],errors=[];
  const api=async(route,data)=>{
    if(data)calls.push(data);
    if(route==='billing/status')return {connected:true,mode:'test'};
    if(route==='billing/records')return [row];
    if(route==='billing/calendar')return edit?[{...row,state:'scheduled',revision:1,due:Date.parse('2027-03-29T08:00Z')}]:[];
    return {contacts:[]};
  };
  await vm.runInNewContext(page+';stripeBillingPage()',{
    crypto,el,api,Option:Element,URLSearchParams,document:{createElement:tag=>Object.assign(new Element(),{tag,setAttribute(){}})},
    window:{confirm:()=>true},loadBillingTemplates:async()=>{},status:(_,msg)=>errors.push(msg)
  });
  assert.deepEqual(errors,[]);
  const all=n=>[n,...n.children.flatMap(all)];
  const nodes=all(edit?elements.agenda:el('billing-records'));
  const form=nodes.find(x=>x.tag==='form');
  const submit=async()=>{form.onsubmit({preventDefault(){}});await new Promise(r=>setImmediate(r))};
  return {calls,form,submit,button:name=>nodes.find(x=>x.textContent===name),inputs:nodes.filter(x=>x.tag==='input')};
}
test('UK calendar rejects missing and repeated hours and converts BST and GMT',async()=>{
  const ui=await render();
  ui.button('Schedule for later').onclick();
  assert.equal(ui.form.hidden,false);
  for(const value of ['2027-03-28T01:30','2027-10-31T01:30','2027-03-29T09:00','2027-12-02T09:00']){
    ui.inputs[0].value=value;
    await ui.submit();
  }
  assert.deepEqual(ui.calls.map(c=>new Date(c.due).toISOString()),['2027-03-29T08:00:00.000Z','2027-12-02T09:00:00.000Z']);
});
test('edit and cancel carry the displayed revision and edited invoice amount',async()=>{
  const ui=await render('invoice',true);
  ui.button('Edit schedule').onclick();
  assert.equal(ui.inputs[0].value,'2027-03-29T09:00');
  ui.inputs[2].value='18.95';
  await ui.submit();
  await ui.button('Cancel schedule').onclick();
  assert.equal(ui.calls[0].terms.amountMinor,1895);
  assert.equal(ui.calls[1].operation,'cancel');
  assert.ok(ui.calls.every(x=>x.revision===1));
});
test('recurring start has required explicit authority and no send now',async()=>{
  const ui=await render('subscription');
  assert.equal(ui.button('Send now'),undefined);
  ui.button('Set start date').onclick();
  assert.equal(ui.inputs[1].required,true);
  ui.inputs[1].checked=true;
  ui.inputs[0].value='2027-03-29T09:00';
  await ui.submit();
  assert.equal(ui.calls[0].authorised,true);
});
