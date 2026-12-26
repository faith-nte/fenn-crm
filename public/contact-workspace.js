import {mountPreferences} from './workflow-builder.js';
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
const button=(text,fn,cls='outline')=>{const b=el('button',text,cls);b.type='button';b.onclick=fn;return b};
const field=(label,control)=>{const e=el('label',label,'contact-field');e.append(control);return e};
const input=(v='',type='text')=>Object.assign(el('input'),{type,value:String(v??'')});
const select=(opts,value='')=>{const s=el('select');for(const [id,name] of opts)s.add(new Option(name,id));s.value=value;return s};
const fmt=t=>{if(!t)return '—';const d=new Date(t);return Number.isFinite(+d)?d.toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'}):'—'};
const money=(n,currency='GBP')=>n==null?'—':new Intl.NumberFormat('en-GB',{style:'currency',currency:String(currency||'GBP').toUpperCase()}).format(n/100);
const plain=v=>new DOMParser().parseFromString(String(v??''),'text/html').body.textContent;
export async function mountContacts(root,api,compose){
 root.replaceChildren();
 const heading=el('div',undefined,'section-heading'),title=el('div');title.append(el('h1','Contacts'),el('p','Manage customers and their activity.','muted'));
 const actions=el('div',undefined,'actions'),file=input('','file');file.accept='.json,application/json';file.hidden=true;
 actions.append(button('Import JSON',()=>file.click()),button('Import archive',()=>run(()=>api('import-archive',{}))),button('+ Add Contact',()=>profile(null),'primary'),file);
 heading.append(title,actions);root.append(heading);
 const tabs=el('div',undefined,'wf-tabs'),feedback=el('p');feedback.setAttribute('role','status');root.append(tabs,feedback);
 const panel=el('section',undefined,'card contact-panel'),dialog=el('dialog',undefined,'contact-profile-dialog');root.append(panel,dialog);
 let current='Contacts',q='',offset=0,filterTag='',archived=false,listId='',tagRows=[],lists=[],picked=new Set(),generation=0,debounce,openToken=0;
 const notice=(message='',error=false)=>{feedback.textContent=message;feedback.classList.toggle('error',error)};
 async function run(fn){notice();try{if(fn)await fn();await loadLookups();await render()}catch(e){notice(e.message,true)}}
 async function loadLookups(){tagRows=await api('contact-tags');}
 function tabBar(){tabs.replaceChildren(...['Contacts','Smart Lists','Tags'].map(x=>{const b=button(x,()=>{current=x;q='';offset=0;filterTag='';listId='';picked.clear();archived=false;void render()},x===current?'wf-selected':'outline');b.setAttribute('aria-pressed',String(x===current));return b}))}
 function tagPicker(parent,initial=[],disabled=false){
  const box=el('fieldset',undefined,'contact-tag-picker');
  box.append(el('legend','Tags'));
  if(!tagRows.length)box.append(el('span','Create reusable tags in the Tags tab.','muted'));
  const controls=tagRows.map(t=>{
   const label=el('label',undefined,'check'),check=input(t.id,'checkbox');
   check.checked=initial.includes(t.id);
   check.disabled=disabled;
   label.append(check,t.name);
   box.append(label);
   return check;
  });
  parent.append(box);
  return ()=>controls.filter(c=>c.checked).map(c=>c.value);
 }
 function tagOptions(){return tagRows.map(t=>[t.id,t.name+' ('+t.count+')'])}
 file.onchange=()=>{const f=file.files[0];file.value='';if(!f)return;void run(async()=>{if(f.size>8_000_000)throw Error('Choose a JSON file no larger than 8 MB');await api('import',JSON.parse(await f.text()));notice('Contact import complete')})};
 async function render(){const mine=++generation;tabBar();panel.replaceChildren();
  if(current==='Tags'){renderTags();return}
  if(current==='Smart Lists'){
   try{lists=await api('contact-lists')}catch(e){notice(e.message,true);return}
   if(mine!==generation)return;
  }
  const top=el('div',undefined,'contact-controls'),search=input(q,'search');search.placeholder='Name, email, phone, company or tag';
  const change=()=>{offset=0;picked.clear();void render()};search.oninput=()=>{q=search.value;offset=0;picked.clear();clearTimeout(debounce);debounce=setTimeout(()=>loadRows(),200)};
  const tags=select([['','All tags'],...tagOptions()],filterTag);tags.onchange=()=>{filterTag=tags.value;change()};
  const state=select([['active','Active contacts'],['archived','Archived contacts']],archived?'archived':'active');state.onchange=()=>{archived=state.value==='archived';change()};
  top.append(field('Search',search),field('Tag',tags),field('Status',state));
  if(current==='Smart Lists'){
   const saved=select([['','All contacts'],...lists.map(l=>[l.id,l.name+' ('+l.count+')'])],listId);saved.onchange=()=>{listId=saved.value;change()};top.append(field('Saved Smart List',saved),button('+ Create Smart List',()=>createList()));
   const presets=[
    ['week 3-6',2,[{field:'tag',op:'is',value:'week_3_6'}]],
    ['Trade Leads Oxon',41,[{field:'tag',op:'is',value:'trade-leads'}]],
    ['good to send',44,[{field:'tag',op:'is not',value:'non-medical'},{field:'globalDnd',op:'is',value:'disabled'}]],
    ['delete',0,[{field:'tag',op:'is',value:'bacp_therapists_phone_sms_capability'}]]
   ];
   const preset=select([['','Select a source list'],...presets.map(([n,count])=>[n,n+' ('+count+')'])]);
   top.append(field('GHL rules · 25 Dec 2026',preset),button('Preview source rules',()=>{
    const item=presets.find(([n])=>n===preset.value);
    if(!item)return notice('Choose a source list first.',true);
    createList({name:item[0],tree:{join:'all',rules:item[2]}},false,true);
   }));
   const active=lists.find(l=>l.id===listId);
   if(active)top.append(button('Edit / rename',()=>createList(active)),button('Duplicate',()=>createList(active,true)),button('Delete list',async()=>{
    if(!confirm('Delete “'+active.name+'”? Contacts will be kept.'))return;
    try{await api('marketing/campaigns',{action:'listDelete',id:active.id,revision:active.revision});listId='';change()}
    catch(e){notice(e.message,true)}
   }));
  }
  panel.append(top);
  const bulk=el('div',undefined,'contact-bulk'),count=el('span','0 selected','muted');
  const apply=()=>{
   dialog.replaceChildren(el('h2','Update tags for '+picked.size+' contacts'));
   const pick=tagPicker(dialog),message=el('p');
   message.setAttribute('role','alert');
   const submit=async action=>{
    const tagIds=pick();
    if(!tagIds.length){message.textContent='Choose at least one tag.';return}
    for(const b of dialog.querySelectorAll('button'))b.disabled=true;
    try{
     await api('contact-tags',{tagIds,action,contactIds:[...picked]});
     picked.clear();
     dialog.close();
     await run();
    }catch(e){message.textContent=e.message}
    finally{for(const b of dialog.querySelectorAll('button'))b.disabled=false}
   };
   const actions=el('div',undefined,'actions');
   actions.append(button('Add tags',()=>submit('assign'),'primary'),button('Remove tags',()=>submit('remove')),button('Cancel',()=>dialog.close()));
   dialog.append(message,actions);
   dialog.showModal();
  };
  const bulkButton=button('Update tags',apply);
  bulkButton.disabled=true;
  bulk.append(count,bulkButton);
  bulk.hidden=archived;panel.append(bulk);
  const table=el('table'),thead=el('thead'),hr=el('tr'),check=input('','checkbox');check.setAttribute('aria-label','Select all contacts on this page');
  const cell=el('th');cell.append(check);hr.append(cell,...['Name','Email','Phone','Company','Tags'].map(x=>el('th',x)));thead.append(hr);const body=el('tbody');table.append(thead,body);const wrap=el('div',undefined,'table-wrap');wrap.append(table);panel.append(wrap);
  const pager=el('div',undefined,'pager'),prev=button('Previous',()=>{offset=Math.max(0,offset-50);void loadRows()}),next=button('Next',()=>{offset+=50;void loadRows()}),label=el('span','Loading…');pager.append(prev,label,next);panel.append(pager);
  let pageIds=[],request=0;check.disabled=archived;const update=()=>{bulkButton.disabled=!picked.size;count.textContent=picked.size+' selected';check.checked=pageIds.length>0&&pageIds.every(id=>picked.has(id));check.indeterminate=pageIds.some(id=>picked.has(id))&&!check.checked};
  check.onchange=()=>{for(const id of pageIds)check.checked?picked.add(id):picked.delete(id);for(const b of body.querySelectorAll('input[type=checkbox]'))b.checked=picked.has(b.value);update()};
  async function loadRows(){const r=++request;try{const data=await api('contacts?'+new URLSearchParams({q,offset,tag:filterTag,listId,archived:archived?'1':'0'}));if(mine!==generation||r!==request)return;if(offset&&offset>=data.total){offset=Math.max(0,Math.floor((data.total-1)/50)*50);return loadRows()}body.replaceChildren();pageIds=data.contacts.map(c=>c.id);label.textContent=data.total?((data.offset+1)+'–'+(data.offset+data.contacts.length)+' of '+data.total):'No matching contacts';prev.disabled=data.offset<=0;next.disabled=data.offset+data.contacts.length>=data.total;
   for(const c of data.contacts){const tr=el('tr'),cb=input('','checkbox');cb.value=c.id;cb.checked=picked.has(c.id);cb.disabled=archived;cb.setAttribute('aria-label','Select '+c.name);cb.onchange=()=>{cb.checked?picked.add(c.id):picked.delete(c.id);update()};const tc=el('td');tc.append(cb);const nm=el('td');nm.append(button(c.name,()=>profile(c),'text-button contact-name'));const t=el('td');for(const x of [...new Set(c.tags)])t.append(el('span',x,'profile-tag'));tr.append(tc,nm,el('td',c.email||'—'),el('td',c.phone||'—'),el('td',c.company||'—'),t);body.append(tr)}update()}catch(e){notice(e.message,true)}};
  await loadRows();
 }
 function renderTags(){const row=el('div',undefined,'contact-controls'),name=input();name.placeholder='New reusable tag';row.append(field('Tag name',name),button('Create tag',()=>run(()=>api('contact-tags',{action:'create',name:name.value})),'primary'));panel.append(row);
  const table=el('table'),h=el('tr');h.append(...['Tag','Contacts',''].map(x=>el('th',x)));const head=el('thead');head.append(h);const body=el('tbody');table.append(head,body);
  for(const t of tagRows){const r=el('tr'),act=el('td');act.append(button('Rename',()=>{const n=prompt('Rename tag',t.name);if(n!==null)void run(()=>api('contact-tags',{action:'rename',id:t.id,name:n}))}));r.append(el('td',t.name),el('td',String(t.count)),act);body.append(r)}panel.append(table)}
 function createList(prior=null,copy=false,source=false){
  const form=el('form',undefined,'smart-editor'),name=input((prior?.name||'')+(copy?' copy':''));
  name.required=true;name.maxLength=100;
  const panel=el('div'),summary=el('p'),preview=el('div'),error=el('p',undefined,'error');
  summary.setAttribute('role','status');error.setAttribute('role','alert');
  const fields=Object.entries({name:'Name',search:'Name or email',firstName:'First name',lastName:'Last name',email:'Email',phone:'Phone',company:'Company',custom:'Custom field',tag:'Tag',stage:'Opportunity stage',subscription:'Subscription status',product:'Subscription product',payment:'Invoice status',appointment:'Appointment status',appointmentDate:'Confirmed appointment date',channel:'Message channel',direction:'Message direction',messageDate:'Message date',created:'Created date',consent:'Marketing email permission',globalDnd:'Global DND'});
  const empty=()=>({field:'name',op:'contains',value:''});
  const initial=['tag','stage','search'].filter(k=>prior?.[k]).map(k=>({field:k,op:k==='search'?'contains':'is',value:prior[k]}));
  const tree=structuredClone(prior?.tree||{join:'all',rules:initial.length?initial:[empty()]});
  let timer,version=0;
  const post=payload=>api('marketing/campaigns',payload);
  function refresh(offset=0){
   const token=++version;clearTimeout(timer);summary.textContent='Checking matches…';preview.replaceChildren();
   timer=setTimeout(async()=>{
    try{
     const data=await post({action:'listPreview',tree,offset});
     if(token!==version||!dialog.open)return;
     summary.textContent=data.total+' matching contacts · '+data.eligible+' eligible for marketing email';
     for(const c of data.rows)preview.append(el('div',c.name+' · '+(c.reason||'Eligible')));
     if(offset)preview.append(button('Previous',()=>refresh(offset-20)));
     if(offset+20<data.total)preview.append(button('Next',()=>refresh(offset+20)));
    }catch(e){if(token===version)summary.textContent=e.message}
   },300);
  }
  function group(g,depth=0){
   const box=el('fieldset'),join=select([['all','All rules (AND)'],['any','Any rule (OR)']],g.join);
   join.onchange=()=>{g.join=join.value;refresh()};box.append(field('Match',join));
   g.rules.forEach((r,index)=>{
    const line=el('div',undefined,'smart-line');
    if(r.rules)line.append(group(r,depth+1));
    else{
     const k=select(fields,r.field),isDate=['created','messageDate','appointmentDate'].includes(r.field);
     k.onchange=()=>{Object.assign(r,{field:k.value,op:['created','messageDate','appointmentDate'].includes(k.value)?'on':'is',value:'',key:''});draw()};
     line.append(field('Field',k));
     if(r.field==='custom'){const key=input(r.key);key.required=true;key.oninput=()=>{r.key=key.value;refresh()};line.append(field('Field name',key))}
     const op=select((isDate?['on','before','after']:['is','contains','is not']).map(x=>[x,x]),r.op);
     op.onchange=()=>{r.op=op.value;refresh()};
     const choices={globalDnd:['enabled','disabled'],consent:['allowed','blocked'],stage:['new','qualified','consultation','proposal','won','lost'],appointment:['pending','confirmed','released'],direction:['inbound','outbound']}[r.field];
     const v=choices?select([['','Choose…'],...choices.map(x=>[x,x])],r.value):input(r.value,isDate?'date':'text');
     v.required=true;v.oninput=()=>{r.value=v.value;refresh()};
     line.append(field('Operator',op),field(isDate?'Date (UTC)':'Value',v));
    }
    line.append(button('Remove',()=>{g.rules.splice(index,1);draw()}));box.append(line);
   });
   box.append(button('+ Rule',()=>{g.rules.push(empty());draw()}));
   if(depth<3)box.append(button('+ Group',()=>{g.rules.push({join:'any',rules:[empty()]});draw()}));
   return box;
  }
  function draw(){panel.replaceChildren(group(tree));refresh()}
  const save=el('button','Save Smart List','primary');save.type='submit';
  form.append(field('List name',name),panel,el('p',source?'Compare members by source ID before saving. A matching count does not prove permission. No contact will be changed or deleted.':'Preview uses current CRM records. Saving sends no messages.','muted'),summary,preview,error,save,button('Cancel',()=>dialog.close()));
  dialog.replaceChildren(el('h2',source?'Preview imported rules':copy?'Duplicate Smart List':prior?'Edit Smart List':'Create Smart List'),form);
  dialog.showModal();draw();
  form.onsubmit=async e=>{
   e.preventDefault();save.disabled=true;
   try{
    const saved=await post({action:'listSave',name:name.value,tree,...(prior&&!copy&&!source?{id:prior.id,revision:prior.revision}:{})});
    dialog.close();listId=saved.id;offset=0;filterTag='';q='';archived=false;picked.clear();
    await render();notice('Smart List saved for Marketing campaigns.');
   }catch(e){error.textContent=e.message}finally{save.disabled=false}
  };
 }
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
    if(row&&d.marketingConsent?.permitted)form.append(el('p','Changing the email address clears its marketing permission.','muted'));
    const status=d.marketingConsent?.permitted;
    const current=status===1?'Consent given':status===0?'Consent withdrawn':'Not recorded';
    const consent=select([['',row?'No change — '+current:'Not recorded'],['yes','Contact gave consent'],['no','Contact withdrew consent']]);
    consent.disabled=!!d.archivedAt;
    if(status===0){consent.disabled=true;form.append(el("p","A previous withdrawal requires separate review before consent can be recorded again.","muted"))}
    const proof=input(),source=field('How and when was consent given or withdrawn?',proof);
    proof.maxLength=500;
    proof.placeholder='For example, signup form on 20 December 2026';
    source.hidden=true;
    const resetDecision=()=>{
     consent.value='';fields.email.required=false;proof.value='';proof.required=false;source.hidden=true;
     consent.options[0].textContent=fields.email.value.trim().toLowerCase()!==String(d.email||'').trim().toLowerCase()&&status===1?'Not recorded for this address':row?'No change — '+current:'Not recorded';
    };
    fields.email.addEventListener('input',resetDecision);
    consent.onchange=()=>{
     source.hidden=!consent.value;proof.required=!!consent.value;proof.value='';
     fields.email.required=!!consent.value;
    };
    form.append(el('h3','Email marketing'),field('Email marketing consent',consent),source,
     el('p','Only record consent the contact has given for this address. Do not disturb and unsubscribe restrictions still apply.','muted'));
    const attrs=el('div');
    function attribute(key='',value=''){
     const line=el('div',undefined,'contact-controls');
     const name=input(key),val=input(value);
     name.maxLength=100;val.maxLength=1000;name.required=true;
     name.disabled=val.disabled=!!d.archivedAt;
     line.append(field('Field name',name),field('Value',val));
     if(!d.archivedAt)line.append(button('Remove field',()=>line.remove(),'text-button'));
     attrs.append(line);
    }
    form.append(el('h3','Custom fields'),attrs);
    for(const entry of Object.entries(d.customFields||{}))attribute(...entry);
    if(!d.archivedAt)form.append(button('Add field',()=>attribute()));
    const original=d.tagIds??[];
    const pick=tagPicker(form,original,!!d.archivedAt);
    const save=el('button',row?'Save changes':'Create contact','primary');
    save.type='submit';save.disabled=!!d.archivedAt;
    form.append(save);
    form.onsubmit=async e=>{
     e.preventDefault();save.disabled=true;
     try{
      const customFields=Object.create(null);
      for(const line of attrs.children){
       const [name,val]=line.querySelectorAll('input'),key=name.value.trim();
       if(Object.hasOwn(customFields,key))throw Error('Duplicate custom field name');
       customFields[key]=val.value;
      }
      const selected=pick();
      const saved=await api('contacts',{...(row?{id:d.id,revision:d.revision}:{}),
       ...(consent.value?{emailConsent:{address:fields.email.value,permitted:consent.value==='yes',evidence:proof.value}}:{}),
       ...Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.value])),customFields,
       addTags:selected.filter(id=>!original.includes(id)),removeTags:original.filter(id=>!selected.includes(id))});
      await loadLookups();await render();await profile(saved);
     }catch(e){say(e.message,true)}finally{save.disabled=false}
    };
    content.append(form);
    if(row){
     const pref=el('div'),permission=el('p',undefined,'muted');
     content.append(pref);
     const showPermission=()=>{permission.textContent=d.marketingAllowed?'Marketing email permitted':'Marketing email blocked'};
     const preferenceApi=async(path,payload)=>{
      const next=await api(path,payload);
      const updated=await api('contacts/'+encodeURIComponent(d.id));
      Object.assign(d, {preferences:next,marketingAllowed:updated.marketingAllowed,emailAllowed:updated.emailAllowed,preferenceHistory:updated.preferenceHistory});
      showPermission();
      say('Preferences saved.');
      return next;
     };
     mountPreferences(pref,preferenceApi,d.id,d.preferences);
     if(d.marketingConsent)content.append(el('p',current+' · Recorded '+fmt(d.marketingConsent.recorded_at),'muted'));
     showPermission();content.append(permission);
     const archive=button(d.archivedAt?'Restore contact':'Archive contact',async()=>{const a=d.archivedAt?'restore':'archive',confirmText=a.toUpperCase();if(prompt('Type '+confirmText+' to confirm')!==confirmText)return;try{await api('contact-archive',{id:d.id,revision:d.revision,action:a,confirmation:confirmText});dialog.close();picked.delete(d.id);await loadLookups();await render();notice('Contact '+(a==='restore'?'restored':'archived'))}catch(e){say(e.message,true)}});content.append(archive);
    }
   }else if(tab==='Messages'){
    if(d.emailAllowed&&compose)content.append(button('New email',()=>compose(d),'primary'));
    if(!d.emailAllowed)content.append(el('p','Email is blocked or unavailable. You can still read the conversation.','muted'));
    const l=el('a','Open unified inbox','primary');l.href='/admin/conversations?'+new URLSearchParams({contact:d.id});content.append(l);group('Conversations',d.threads,t=>{const a=el('a', (t.subject||'Conversation')+' · '+fmt(t.sentAt)+(t.unread?' · '+t.unread+' unread':''),'contact-history-item');a.href='/admin/conversations?'+new URLSearchParams({contact:d.id,thread:t.id});return a});
   }else if(tab==='Activity'){
    group('Appointments',d.appointments,a=>el('p',fmt(a.starts)+' · '+a.state,'contact-history-item'));group('Opportunities',d.opportunities,o=>el('p',o.title+' · '+o.stage+' · '+money(o.amount_minor),'contact-history-item'));
    group('Workflow enrolment',d.workflows,w=>el('p',w.name+' v'+w.version+' · '+w.state+' · '+fmt(w.updated_at),'contact-history-item'));
    group('Workflow activity',d.steps,w=>el('p',[w.name+' v'+w.version,w.state,w.reason,fmt(w.at)].filter(Boolean).join(' · '),'contact-history-item'));
    group('Automation jobs',d.jobs,j=>el('p',[j.trigger,j.state,fmt(j.due_at)].join(' · '),'contact-history-item'));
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
