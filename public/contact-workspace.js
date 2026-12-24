import {mountPreferences} from './workflow-builder.js';
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
const button=(text,fn,cls='outline')=>{const b=el('button',text,cls);b.type='button';b.onclick=fn;return b};
const field=(label,control)=>{const e=el('label',label,'contact-field');e.append(control);return e};
const input=(v='',type='text')=>Object.assign(el('input'),{type,value:String(v??'')});
const select=(opts,value='')=>{const s=el('select');for(const [id,name] of opts)s.add(new Option(name,id));s.value=value;return s};
const fmt=t=>{if(!t)return '—';const d=new Date(t);return Number.isFinite(+d)?d.toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'}):'—'};
const money=(n,currency='GBP')=>n==null?'—':new Intl.NumberFormat('en-GB',{style:'currency',currency:String(currency||'GBP').toUpperCase()}).format(n/100);
const plain=v=>new DOMParser().parseFromString(String(v??''),'text/html').body.textContent;
export async function mountContacts(root,api){
 root.replaceChildren();
 const heading=el('div',undefined,'section-heading'),title=el('div');title.append(el('h1','Contacts'),el('p','Manage customers and their activity.','muted'));
 const actions=el('div',undefined,'actions'),file=input('','file');file.accept='.json,application/json';file.hidden=true;
 actions.append(button('Import JSON',()=>file.click()),button('Import archive',()=>run(()=>api('import-archive',{}))),button('+ Add Contact',()=>profile(null),'primary'),file);
 heading.append(title,actions);root.append(heading);
 const tabs=el('div',undefined,'wf-tabs'),feedback=el('p');feedback.setAttribute('role','status');root.append(tabs,feedback);
 const panel=el('section',undefined,'card contact-panel'),dialog=el('dialog',undefined,'contact-profile-dialog');root.append(panel,dialog);
 let current='Contacts',q='',offset=0,filterTag='',archived=false,listId='',tagRows=[],lists=[],picked=new Set(),generation=0,debounce,openToken=0;
 const notice=(message='',error=false)=>{feedback.textContent=message;feedback.classList.toggle('error',error)};
 async function run(fn,reload=true){notice();try{await fn();if(reload){await loadLookups();await render()}}catch(e){notice(e.message,true)}}
 async function loadLookups(){tagRows=await api('contact-tags');const m=await api('marketing/campaigns');lists=m.lists}
 function tabBar(){tabs.replaceChildren(...['Contacts','Smart Lists','Tags'].map(x=>{const b=button(x,()=>{current=x;q='';offset=0;filterTag='';listId='';picked.clear();archived=false;void render()},x===current?'wf-selected':'outline');b.setAttribute('aria-pressed',String(x===current));return b}))}
 function tagOptions(){return tagRows.map(t=>[t.id,t.name+' ('+t.count+')'])}
 file.onchange=()=>{const f=file.files[0];file.value='';if(!f)return;void run(async()=>{if(f.size>8_000_000)throw Error('Choose a JSON file no larger than 8 MB');await api('import',JSON.parse(await f.text()));notice('Contact import complete')})};
 async function render(){const mine=++generation;tabBar();panel.replaceChildren();
  if(current==='Tags'){renderTags();return}
  const top=el('div',undefined,'contact-controls'),search=input(q,'search');search.placeholder='Name, email, phone, company or tag';
  const change=()=>{offset=0;picked.clear();void render()};search.oninput=()=>{q=search.value;offset=0;picked.clear();clearTimeout(debounce);debounce=setTimeout(()=>loadRows(),200)};
  const tags=select([['','All tags'],...tagOptions()],filterTag);tags.onchange=()=>{filterTag=tags.value;change()};
  const state=select([['active','Active contacts'],['archived','Archived contacts']],archived?'archived':'active');state.onchange=()=>{archived=state.value==='archived';change()};
  top.append(field('Search',search),field('Tag',tags),field('Status',state));
  if(current==='Smart Lists'){
   const saved=select([['','All contacts'],...lists.map(l=>[l.id,l.name+' ('+l.count+')'])],listId);saved.onchange=()=>{listId=saved.value;change()};top.append(field('Saved Smart List',saved),button('+ Create Smart List',createList));
  }
  panel.append(top);
  const bulk=el('div',undefined,'contact-bulk'),count=el('span','0 selected','muted'),bulkTag=select([['','Choose a tag'],...tagOptions()]);bulkTag.setAttribute('aria-label','Bulk tag');
  const bulkAct=async action=>{if(!bulkTag.value||!picked.size){notice('Select contacts and a tag.',true);return}await run(()=>api('contact-tags',{id:bulkTag.value,action,contactIds:[...picked]}));picked.clear()};
  bulk.append(count,bulkTag,button('Add tag',()=>bulkAct('assign')),button('Remove tag',()=>bulkAct('remove')));bulk.hidden=archived;panel.append(bulk);
  const table=el('table'),thead=el('thead'),hr=el('tr'),check=input('','checkbox');check.setAttribute('aria-label','Select all contacts on this page');
  const cell=el('th');cell.append(check);hr.append(cell,...['Name','Email','Phone','Company','Tags'].map(x=>el('th',x)));thead.append(hr);const body=el('tbody');table.append(thead,body);const wrap=el('div',undefined,'table-wrap');wrap.append(table);panel.append(wrap);
  const pager=el('div',undefined,'pager'),prev=button('Previous',()=>{offset=Math.max(0,offset-50);void loadRows()}),next=button('Next',()=>{offset+=50;void loadRows()}),label=el('span','Loading…');pager.append(prev,label,next);panel.append(pager);
  let pageIds=[],request=0;const update=()=>{count.textContent=picked.size+' selected';check.checked=pageIds.length>0&&pageIds.every(id=>picked.has(id));check.indeterminate=pageIds.some(id=>picked.has(id))&&!check.checked};
  check.onchange=()=>{for(const id of pageIds)check.checked?picked.add(id):picked.delete(id);for(const b of body.querySelectorAll('input[type=checkbox]'))b.checked=picked.has(b.value);update()};
  async function loadRows(){const r=++request;try{const data=await api('contacts?'+new URLSearchParams({q,offset,tag:filterTag,listId,archived:archived?'1':'0'}));if(mine!==generation||r!==request)return;body.replaceChildren();pageIds=data.contacts.map(c=>c.id);label.textContent=data.total?((data.offset+1)+'–'+(data.offset+data.contacts.length)+' of '+data.total):'No matching contacts';prev.disabled=data.offset<=0;next.disabled=data.offset+data.contacts.length>=data.total;
   for(const c of data.contacts){const tr=el('tr'),cb=input('','checkbox');cb.value=c.id;cb.checked=picked.has(c.id);cb.disabled=archived;cb.setAttribute('aria-label','Select '+c.name);cb.onchange=()=>{cb.checked?picked.add(c.id):picked.delete(c.id);update()};const tc=el('td');tc.append(cb);const nm=el('td');nm.append(button(c.name,()=>profile(c),'text-button contact-name'));const t=el('td');for(const x of [...new Set(c.tags)])t.append(el('span',x,'profile-tag'));tr.append(tc,nm,el('td',c.email||'—'),el('td',c.phone||'—'),el('td',c.company||'—'),t);body.append(tr)}update()}catch(e){notice(e.message,true)}};
  await loadRows();
 }
 function renderTags(){const row=el('div',undefined,'contact-controls'),name=input();name.placeholder='New reusable tag';row.append(field('Tag name',name),button('Create tag',()=>run(()=>api('contact-tags',{action:'create',name:name.value})),'primary'));panel.append(row);
  const table=el('table'),h=el('tr');h.append(...['Tag','Contacts',''].map(x=>el('th',x)));const head=el('thead');head.append(h);const body=el('tbody');table.append(head,body);
  for(const t of tagRows){const r=el('tr'),act=el('td');act.append(button('Rename',()=>{const n=prompt('Rename tag',t.name);if(n!==null)void run(()=>api('contact-tags',{action:'rename',id:t.id,name:n}))}));r.append(el('td',t.name),el('td',String(t.count)),act);body.append(r)}panel.append(table)}
 function createList(){const name=prompt('Smart List name');if(!name)return;const tag=tagRows.find(t=>t.id===filterTag)?.name||'';const search=prompt('Name/email filter (blank to omit)',q);if(search===null)return;const stage=prompt('Pipeline stage (new, qualified, consultation, proposal, won, lost; blank to omit)','');if(stage===null)return;void run(async()=>{const l=await api('marketing/campaigns',{action:'list',name,tag,search,stage});listId=l.id;notice('Smart List saved for Marketing campaigns.')})}
 async function profile(row){const token=++openToken;dialog.replaceChildren();if(!dialog.open)dialog.showModal();dialog.append(el('p','Loading contact…'));let d;
  try{d=row?await api('contacts/'+encodeURIComponent(row.id)):{firstName:'',lastName:'',email:'',phone:'',company:'',customFields:{},tags:[]};if(token!==openToken)return;draw(d,row)}catch(e){dialog.replaceChildren(el('p',e.message,'error'),button('Close',()=>dialog.close()))}}
 function draw(d,row){dialog.replaceChildren();const title=el('div',undefined,'dialog-heading'),heading=el('div');heading.append(el('h2',row?d.name:'Add Contact'),el('p',d.archivedAt?'Archived · history retained':row?'Contact profile':'Create a CRM record','muted'));title.append(heading,button('Close',()=>dialog.close()));dialog.append(title);
  if(d.tags?.length){const tagLine=el('div',undefined,'contact-profile-tags');for(const t of [...new Set(d.tags)])tagLine.append(el('span',t,'profile-tag'));dialog.append(tagLine)}
  const error=el('p');error.setAttribute('role','status');dialog.append(error);const say=(s,bad=false)=>{error.textContent=s;error.classList.toggle('error',bad)};
  const bar=el('div',undefined,'wf-tabs'),content=el('section',undefined,'contact-profile-content');dialog.append(bar,content);
  const redraw=(tab='Details')=>{bar.replaceChildren(...(row?['Details','Messages','Activity','Payments']:['Details']).map(x=>button(x,()=>redraw(x),x===tab?'wf-selected':'outline')));content.replaceChildren();
   const group=(name,items,render)=>{const box=el('section',undefined,'contact-history');box.append(el('h3',name));if(!items?.length)box.append(el('p','No records.','muted'));else for(const x of items)box.append(render(x));content.append(box)};
   if(tab==='Details'){
    const form=el('form',undefined,'contact-editor'),grid=el('div',undefined,'contact-editor-grid'),fields={};for(const [k,label,type] of [['firstName','First name','text'],['lastName','Last name','text'],['email','Email address','email'],['phone','Phone number','tel'],['company','Company','text']]){const i=input(d[k],type);i.disabled=!!d.archivedAt;fields[k]=i;grid.append(field(label,i))}form.append(grid);
    const custom=el('textarea');custom.rows=5;custom.placeholder='Field name: value (one per line)';custom.value=Object.entries(d.customFields||{}).map(([k,v])=>k+': '+v).join('\n');custom.disabled=!!d.archivedAt;form.append(field('Custom fields',custom));
    const save=el('button',row?'Save changes':'Create contact','primary');save.type='submit';save.disabled=!!d.archivedAt;form.append(save);form.onsubmit=async e=>{e.preventDefault();save.disabled=true;try{const customFields=Object.create(null);for(const line of custom.value.split('\n').filter(x=>x.trim())){const ix=line.indexOf(':');if(ix<1)throw Error('Use Field name: value');const k=line.slice(0,ix).trim();if(Object.hasOwn(customFields,k))throw Error('Duplicate custom field name');customFields[k]=line.slice(ix+1).trim()}const saved=await api('contacts',{...(row?{id:d.id,revision:d.revision}:{}),...Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.value])),customFields});await loadLookups();await render();await profile(saved)}catch(e){say(e.message,true)}finally{save.disabled=false}};content.append(form);
    if(row){const section=el('section',undefined,'contact-history');section.append(el('h3','Tags'));const s=select([['','Choose a tag'],...tagOptions()]);const add=async action=>{try{await api('contact-tags',{action,id:s.value,contactIds:[d.id]});await loadLookups();await render();await profile(d)}catch(e){say(e.message,true)}};const line=el('div',undefined,'contact-controls');line.append(s,button('Add',()=>add('assign')),button('Remove',()=>add('remove')));if(!d.archivedAt)section.append(line);content.append(section);
     const pref=el('div');content.append(pref);mountPreferences(pref,api,d.id,d.preferences);content.append(el('p','Marketing consent: '+(d.marketingConsent?.permitted===1?'Recorded permission':d.marketingConsent?.permitted===0?'Withdrawn':'Not recorded'),'muted'));
     const archive=button(d.archivedAt?'Restore contact':'Archive contact',async()=>{const a=d.archivedAt?'restore':'archive',confirmText=a.toUpperCase();if(prompt('Type '+confirmText+' to confirm')!==confirmText)return;try{await api('contact-archive',{id:d.id,revision:d.revision,action:a,confirmation:confirmText});dialog.close();await loadLookups();await render();notice('Contact '+(a==='restore'?'restored':'archived'))}catch(e){say(e.message,true)}});content.append(archive);
    }
   }else if(tab==='Messages'){
    const l=el('a','Open unified inbox','primary');l.href='/admin/conversations?'+new URLSearchParams({contact:d.id});content.append(l);group('Conversations',d.threads,t=>{const a=el('a', (t.subject||'Conversation')+' · '+fmt(t.sentAt)+(t.unread?' · '+t.unread+' unread':''),'contact-history-item');a.href='/admin/conversations?'+new URLSearchParams({contact:d.id,thread:t.id});return a});
   }else if(tab==='Activity'){
    group('Appointments',d.appointments,a=>el('p',fmt(a.starts)+' · '+a.state,'contact-history-item'));group('Opportunities',d.opportunities,o=>el('p',o.title+' · '+o.stage+' · '+money(o.amount_minor),'contact-history-item'));
    group('Workflow enrolment',d.workflows,w=>el('p',w.name+' · '+w.state+' · '+fmt(w.updated_at),'contact-history-item'));
    group('Contact activity',d.activity,a=>el('p',a.operation.replaceAll('_',' ')+' · '+fmt(a.at),'contact-history-item'));
    group('Native events',d.events,a=>el('p',a.type+' · '+a.status+' · '+fmt(a.created_at),'contact-history-item'));
    group('Preference history',d.preferenceHistory,a=>el('p',a.source+' · '+fmt(a.at),'contact-history-item'));
    group('Notes',d.notes,n=>el('p',plain(n.body||n.title||n.note),'contact-history-item'));group('Tasks',d.tasks,n=>el('p',plain(n.body||n.title||n.note),'contact-history-item'));
   }else{
    group('Stripe subscriptions',d.subscriptions,s=>el('p',s.product+' · '+s.status+' · '+money(s.amount_minor,s.currency)+(s.period_end?' · '+fmt(s.period_end):''),'contact-history-item'));
    group('CRM billing records',d.billing,b=>el('p',b.description+' · '+b.kind+' · '+b.status+' · '+money(b.amount_minor,b.currency)+' · '+b.mode,'contact-history-item'));const a=el('a','Open Payments','outline');a.href='/admin/payments';content.append(a);
   }
  };redraw();
 }
 try{await loadLookups();await render()}catch(e){notice(e.message,true)}
}
