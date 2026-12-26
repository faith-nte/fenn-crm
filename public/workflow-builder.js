const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
const btn=(text,click,cls='outline')=>{const e=node('button',text,cls);e.type='button';e.onclick=click;return e};
const select=(items,value)=>{const e=node('select');for(const item of items)e.append(new Option(item[1],item[0],false,item[0]===value));return e};
const field=(title,control)=>{const e=node('label',title);e.append(control);return e};
const input=(value='',type='text')=>{const e=node('input');e.type=type;e.value=value;return e};
const fmt=t=>t?new Date(t).toLocaleString('en-GB'):'—';
const table=(headers,rows)=>{const wrapper=node('div',undefined,'table-wrap'),t=node('table'),h=node('tr');for(const s of headers){const th=node('th',s);th.scope='col';h.append(th)}const head=node('thead');head.append(h);t.append(head);const body=node('tbody');for(const row of rows){const tr=node('tr');for(const val of row){const td=node('td');if(val instanceof Node)td.append(val);else td.textContent=String(val??'—');tr.append(td)}body.append(tr)}t.append(body);wrapper.append(t);return wrapper};
export function mountPreferences(root,api,id,p){
 if(!p)return;
 const controls={},box=node('section',undefined,'wf-preferences');box.append(node('h3','Communication preferences'));
 for(const [key,title] of [['global','All communications'],['email','Email'],['sms','SMS']]){const c=input('','checkbox');c.checked=p[key];controls[key]=c;box.append(field('Do not disturb · '+title,c))}
 if(p.providerBlock)box.append(node('p','Email blocked by a provider complaint or permanent delivery failure.','wf-inherited'));
 const inherited=[p.legacyGlobal&&'All communications',p.legacyEmail&&'Email',p.legacySms&&'SMS'].filter(Boolean);
 if(inherited.length){
   const note=node('aside',undefined,'wf-inherited');
   note.append(node('strong','Imported restrictions'),node('p',inherited.join(' · ')),
     node('small','These restrictions stay active when you clear the boxes above.'));
   box.append(note);
 }
 const result=node('p');box.append(btn('Save preferences',async()=>{try{const next=await api('contact-preferences',{id,...Object.fromEntries(Object.entries(controls).map(([k,v])=>[k,v.checked]))});mountPreferences(root,api,id,next)}catch(e){result.textContent=e.message}},'primary'),result);root.replaceChildren(box);
}
export async function mountGraphWorkspace(root,api){
 let dispose, data,templates=[],tab='Workflows',q='',status='current',folder='',page=0,editing=null,def=null,detailTab='Builder',dirty=false;
 const feedback=node('p');feedback.setAttribute('role','status');
 const act=async(fn)=>{try{feedback.textContent='';await fn()}catch(e){feedback.textContent=e.message}};
 async function reload(id){data=await api('automation/graphs'+(id?'?id='+encodeURIComponent(id):''));if(id){
   editing=data.workflows.find(w=>w.id===id);
   if(!editing)throw Error('Workflow no longer available. Refresh the page.');
   def={name:editing.name,description:editing.description,folderId:editing.folder_id,definition:JSON.parse(editing.draft)};
  }render()}
 const op=async(operation,payload={})=>api('automation/graphs',{operation,...payload});
 const idPayload=()=>({id:editing.id,revision:editing.revision});
 const discard=()=>!dirty||confirm('Discard unsaved changes?');
 const open=async(w)=>{if(!discard())return;dirty=false;detailTab='Builder';await reload(w.id)};
 const newDraft=()=>{if(!discard())return;editing={};def={name:'Untitled workflow',description:'',folderId:folder,definition:{trigger:'contact.created',stage:null,actions:[]}};dirty=true;detailTab='Builder';render()};
 async function save(){
  if(root.inert)return;
  root.inert=true;
  try{const w=await op('save',{...def,...(editing.id?idPayload():{})});editing=w;dirty=false;await reload(w.id);feedback.textContent='Draft saved.';} finally{root.inert=false}}
 const nav=(items,current,onSelect)=>{const bar=node('div',undefined,'wf-tabs');for(const s of items){const b=btn(s,()=>onSelect(s));b.classList.toggle('wf-selected',s===current);b.setAttribute('aria-pressed',String(s===current));bar.append(b)}return bar};
 function render(){
  dispose?.(); dispose=null;root.replaceChildren();const heading=node('div',undefined,'section-heading');heading.append(node('h1','Automation'));root.append(heading,nav(['Workflows','Overview','Global Workflow Settings','GHL review'],tab,s=>{if(discard()){editing=null;dirty=false;tab=s;render()}}),feedback);
  if(editing){editor();return}
  if(tab==='GHL review'){
   const panel=node('section',undefined,'card'),search=input('','search'),report=node('div');
   panel.append(node('h2','Published in GoHighLevel'),node('p','26 December snapshot. Match names and check the rules before enabling delivery. Enrolment counts are from GHL.'),field('Find a source workflow',search),report);root.append(panel);
   act(async()=>{
    const rows=await api('automation/source-review');
    const display=()=>{
     const found=rows.filter(r=>(r.folder+' '+r.name).toLowerCase().includes(search.value.toLowerCase()));
     report.replaceChildren(node('p',found.length+' of '+rows.length+' published workflows'),table(['Folder','Workflow','Enrolled now','Fenn name match','Related service','Check'],found.map(r=>[r.folder,r.name,r.enrolled,r.matches.join(', ')||'None',r.handler||'—',r.check])));
    };
    search.oninput=display;display();
   });return;
  }
  if(tab==='Global Workflow Settings'){const panel=node('section',undefined,'card');panel.append(node('h2','Native workflow execution'),node('p',data.settings.enabled?'Published workflows may enrol new contacts. Published workflows send automatically when email delivery is enabled and consent checks pass. Test emails require confirmation.':'New workflow execution is paused. Existing automations are unchanged.'),btn(data.settings.enabled?'Pause new workflows':'Enable published workflows',()=>act(async()=>{const enabled=!data.settings.enabled,confirmation=enabled?'ENABLE WORKFLOWS':'PAUSE WORKFLOWS';if(prompt('Type '+confirmation+' to confirm')!==confirmation)return;await op('settings',{enabled,confirmation});await reload()}),'primary'));root.append(panel);return}
  if(tab==='Overview'){const grid=node('div',undefined,'wf-metrics');for(const [name,value] of [['Workflows',data.workflows.length],['Published',data.workflows.filter(w=>w.status==='active').length],['Enrolled',data.workflows.reduce((n,w)=>n+w.total,0)],['Active',data.workflows.reduce((n,w)=>n+w.active,0)],['Completed',data.workflows.reduce((n,w)=>n+w.completed,0)],['Failed',data.workflows.reduce((n,w)=>n+w.failed,0)]]){const metric=node('section',undefined,'card');metric.append(node('span',name,'muted'),node('strong',String(value)));grid.append(metric)}root.append(grid);return}
  const panel=node('section',undefined,'card'),controls=node('div',undefined,'wf-controls'),search=input(q,'search');search.placeholder='Search workflows';search.oninput=()=>{q=search.value;page=0;list()};const folderSelect=select([['','All folders'],...data.folders.map(f=>[f.id,f.name])],folder);folderSelect.onchange=()=>{folder=folderSelect.value;page=0;list()};const state=select([['current','All except archived'],['draft','Draft'],['active','Published'],['paused','Paused'],['archived','Archived'],['all','All statuses']],status);state.onchange=()=>{status=state.value;page=0;list()};
  const create=select([['','Create Workflow'],['scratch','Start from Scratch'],['blueprint','Use Existing Blueprint']],'');create.onchange=()=>{const value=create.value;create.value='';if(value==='scratch')newDraft();else if(value==='blueprint'){pick.hidden=false}};
  const pick=node('div',undefined,'wf-controls');pick.hidden=true;const bp=select([['','Choose a compatible existing blueprint'],...data.blueprints.map(w=>[w.id,w.name])],'');pick.append(field('Blueprint',bp),btn('Create draft',()=>act(async()=>{if(!bp.value)throw Error('Select a blueprint');const w=await op('blueprint',{id:bp.value});await open(w)})));
  controls.append(field('Search',search),field('Folder',folderSelect),field('Status',state),btn('Create Folder',()=>act(async()=>{const name=prompt('Folder name');if(name){await op('folder',{name});await reload()}})),field('New workflow',create));panel.append(controls,pick);
  const content=node('div');panel.append(content);root.append(panel);
  function list(){const rows=data.workflows.filter(w=>(!folder||w.folder_id===folder)&&(status==='all'||status==='current'&&w.status!=='archived'||status===w.status)&&[w.name,w.description].join(' ').toLowerCase().includes(q.toLowerCase()));const max=Math.max(0,Math.ceil(rows.length/15)-1);page=Math.min(page,max);content.replaceChildren(table(['Workflow','Status','Created','Last updated','Total enrolled','Active','Completed','Failed'],rows.slice(page*15,page*15+15).map(w=>[btn(w.name,()=>act(()=>open(w))),w.status==='active'?'Published':w.status,fmt(w.created_at),fmt(w.updated_at),w.total,w.active,w.completed,w.failed])));if(!rows.length){
   const blank=node('div',undefined,'wf-empty');
   const filtered=q||status!=='current'||folder;
   blank.append(node('h3',filtered?'No matching workflows':'Create your first workflow'),
     node('p',filtered?'Change the search or filters to see more workflows.':'Start with a trigger, then drag actions onto the canvas.','muted'),
     btn(filtered?'Clear filters':'+ Create workflow',()=>{if(filtered){q='';status='current';folder='';page=0;render()}else newDraft()},filtered?'outline':'primary'));
   content.replaceChildren(blank);return
  }const pager=node('div',undefined,'actions');const prev=btn('Previous',()=>{page--;list()}),next=btn('Next',()=>{page++;list()});prev.disabled=page===0;next.disabled=page>=max;pager.append(prev,node('span',`${rows.length} workflows · Page ${page+1} of ${max+1}`,'muted'),next);content.append(pager)}list();
 }
 async function testWorkflow(){
  const dialog=node('dialog',undefined,'wf-test');
  dialog.setAttribute('aria-labelledby','wf-test-title');
  const title=node('h2','Workflow test'),results=node('div');
  title.id='wf-test-title';
  results.setAttribute('aria-live','polite');
  const header=node('header');
  header.append(title,btn('Close',()=>dialog.close()));
  const picker=node('div',undefined,'wf-test-picker');
  const mode=select([['crm','Search CRM contacts'],['manual','Enter an email address'],['sample','Use sample contact Alex']],'crm');
  const fields=node('div'),search=input('','search'),email=input('','email'),name=input();
  search.placeholder='Search by name, email or phone';
  const matches=node('div',undefined,'wf-test-matches'),notice=node('small');
  notice.setAttribute('role','status');
  let selected=null,generation=0,timer;
  const preview=btn('Preview workflow',runPreview,'primary');
  const edit=btn('Change contact',()=>{results.replaceChildren();picker.hidden=false;edit.hidden=true;mode.focus()});
  edit.hidden=true;
  function lookup(){
   const id=++generation;
   clearTimeout(timer);selected=null;matches.replaceChildren();
   preview.disabled=true;
   notice.textContent='Finding contacts…';
   timer=setTimeout(async()=>{
    try{
     const r=await api('contacts?'+new URLSearchParams({q:search.value.trim(),offset:0}));
     if(!dialog.open||id!==generation)return;
     notice.textContent=r.total>8?'Showing 8 matches. Type more to narrow the list.':r.total?'Select a contact to preview.':'No matches. Try another search or enter an email.';
     for(const c of r.contacts.slice(0,8)){
      const option=btn('',()=>{
       for(const b of matches.children)b.setAttribute('aria-pressed',String(b===option));
       selected=c.id;preview.disabled=false;notice.textContent='Selected '+c.name;
      });
      option.append(node('strong',c.name),node('span',c.email||c.phone||'No email'));
      option.setAttribute('aria-pressed','false');matches.append(option);
     }
    }catch(e){if(id===generation)notice.textContent=e.message}
   },180);
  }
  search.oninput=lookup;
  mode.onchange=()=>{
   generation++;clearTimeout(timer);fields.replaceChildren();preview.disabled=false;
   if(mode.value==='crm'){fields.append(field('Find contact',search),matches,notice);lookup()}
   if(mode.value==='manual')fields.append(field('Email address',email),field('Name for unmatched preview (optional)',name),
    node('small','A matched address uses the CRM name and tags. Unmatched addresses can only be previewed.'));
  };
  picker.append(field('Test contact',mode),fields,preview);
  dialog.append(header,node('p','Preview first. Only a separately confirmed email can be sent. No workflow enrolment.','muted'),picker,edit,results);
  dialog.onclose=()=>{clearTimeout(timer);dialog.remove()};
  document.body.append(dialog);
  dialog.showModal();
  const base={...(editing.id?idPayload():{}),definition:def.definition};
  if(!base.definition.actions.length){picker.hidden=true;results.textContent='Add an action before testing this workflow.';return}
  mode.onchange();search.focus();
  async function runPreview(){
   const target=mode.value==='crm'?{id:selected}:mode.value==='manual'?{email:email.value.trim(),name:name.value.trim()}:null;
   if(mode.value==='manual'&&(!email.value||!email.reportValidity())){email.focus();return}
   if(mode.value==='crm'&&!selected)return;
   picker.hidden=true;results.textContent='Simulating steps…';
  const definition=def.definition;
  try{
   if(!definition.actions.length)throw Error('Add an action before testing this workflow.');
   const missing=definition.actions.findIndex(a=>a.type==='send_email'&&!a.templateId);
   if(missing>=0)throw Error('Choose a template for the email in step '+(missing+1)+'.');
   const r=await op('test',{...base,target});
   if(!dialog.open)return;
   const trigger=data.triggers.find(t=>t.id===definition.trigger)?.label||definition.trigger;
   results.replaceChildren(node('p',[r.recipient.name,r.recipient.email].filter(Boolean).join(' · ')),node('strong',trigger+' · '+r.delayMinutes+' min total wait'));
   const path=new Map(r.steps.map(step=>[step.step,step]));
   let elapsed=0;
   definition.actions.forEach((a,index)=>{
    const step=path.get(index+1),card=node('section');
    const label=data.actions.find(x=>x.id===a.type)?.label||a.type;
    card.append(node('strong',(index+1)+'. '+label));
    if(!step)card.append(node('span','Skipped','muted'));
    else{
     if(a.type==='wait')elapsed=step.elapsedMinutes;
     card.append(node('span',elapsed?'After '+elapsed+' min':'At start','muted'));
     if(step.preview){
      card.append(node('p','Subject: '+step.preview.subject),node('div',step.preview.body,'wf-test-body'),
       node('small',[step.blocked,!r.testDeliveryEnabled&&'Test sending is disabled. Check workflow delivery and SMTP settings.'].filter(Boolean).join(' ')||'No email sent yet.'));
      if(step.fingerprint){
       const send=btn('Send test email',async()=>{
        if(!confirm('Send one real test email now to '+r.recipient.name+' <'+r.recipient.email+'>?\n\n[CRM TEST] '+step.preview.subject+'\n\nThe workflow delay will be skipped.'))return;
        send.disabled=true;edit.disabled=true;
        const state=card.querySelector('small');state.textContent='Sending…';
        try{
         await op('send_test_email',{...base,target,step:step.step,fingerprint:step.fingerprint,
          requestId:crypto.randomUUID(),confirmation:'SEND TEST'});
         state.textContent='Test email accepted by SMTP.';
        }catch(e){state.textContent=e.message}finally{edit.disabled=false}
       },'primary');
       send.disabled=!r.testDeliveryEnabled;
       card.append(send);
      }
     }else{
      const detail=a.type==='condition'?a.value+' · '+(step.matched?'Yes':'No'):
       a.type==='wait'?a.minutes+' min':a.value||a.stage||a.channel;
      if(detail)card.append(node('p',detail));
     }
    }
    results.append(card);
   });
  }catch(e){results.replaceChildren(node('strong','Test could not run'),node('p',e.message))}finally{edit.hidden=false;dialog.scrollTop=0}
  }
 }
 function editor(){
  const top=node('div',undefined,'section-heading');top.append(btn('Back to workflows',()=>{if(discard()){editing=null;dirty=false;render()}}),node('h2',def.name),node('span',editing.status==='active'?'Published':editing.status||'draft','automation-pill automation-'+(editing.status||'draft')));root.append(top,nav(['Builder','Settings','Enrolment History','Execution Logs'],detailTab,s=>{detailTab=s;render()}));
  const panel=node('section',undefined,'card');root.append(panel);
  if(detailTab==='Enrolment History'||detailTab==='Execution Logs'){const isHistory=detailTab==='Enrolment History';panel.append(isHistory?table(['Contact ID','Version','State','Enrolled','Updated'],data.enrolments.map(e=>[e.contact_id,e.version,e.state,fmt(e.created_at),fmt(e.updated_at)])):table(['Time','Step','State','Reason'],data.logs.map(l=>[fmt(l.at),l.step+1,l.state,l.reason])));return}
  if(detailTab==='Settings'&&editing.status==='archived'){panel.append(node('p',def.description||'No description.'));return}
  if(detailTab==='Settings'){
   for(const [label,key] of [['Workflow name','name'],['Description','description']]){const c=input(def[key]);c.oninput=()=>{def[key]=c.value;dirty=true};panel.append(field(label,c))}
   const f=select([['','No folder'],...data.folders.map(f=>[f.id,f.name])],def.folderId||'');f.onchange=()=>{def.folderId=f.value;dirty=true};panel.append(field('Folder',f),node('p','One enrolment per contact per published version. Workflow-generated events do not recursively enrol contacts.','muted'));
  }else{
   panel.className='fs-panel';
   panel.textContent='Loading workflow editor…';
   import('./workflow-flow.js').then(({mountStudio})=>{
    if (!panel.isConnected) return;
    panel.replaceChildren();
    dispose=mountStudio(panel,{
     definition:def.definition, data, templates, readOnly:editing.status==='archived',
     onChange:definition=>{def.definition=definition;dirty=true;feedback.textContent='';}
    });
   }).catch(()=>{panel.textContent='Could not load the workflow editor. Reopen the Builder tab to retry.'});
  }
  const controls=node('div',undefined,'actions wf-controls');if(editing.status!=='archived')controls.append(btn('Save draft',()=>act(save),'primary'),btn('Test workflow',()=>act(testWorkflow)));
  if(editing.id&&editing.status!=='archived'){for(const [label,operation] of [['Duplicate','duplicate'],['Pause','pause'],['Archive','archive'],['Publish','publish']])controls.append(btn(label,()=>act(async()=>{
   if(dirty)throw Error('Save the draft before continuing.');
   if(operation==='publish'&&prompt('Type PUBLISH to publish the saved version')!=='PUBLISH')return;
   if(['pause','archive'].includes(operation)&&!confirm(label+' this workflow and cancel pending actions?'))return;
   const r=await op(operation,{...idPayload(),confirmation:operation==='publish'?'PUBLISH':undefined});
   if(operation==='duplicate'){await open(r);return}await reload(editing.id);feedback.textContent=label+' complete.';
  }),operation==='publish'?'primary':'outline'))}
  (detailTab==='Builder'?top:panel).append(controls);if(editing.status==='archived')panel.append(node('p','Archived workflows are read-only.','muted'));
 }
 templates=(await api('marketing/templates')).templates;await reload();
}
