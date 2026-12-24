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
 if(p.legacyGlobal||p.legacyEmail||p.legacySms)box.append(node('p','Imported suppression remains effective even if these controls are cleared.','muted'));
 const result=node('p');box.append(btn('Save preferences',async()=>{try{const next=await api('contact-preferences',{id,...Object.fromEntries(Object.entries(controls).map(([k,v])=>[k,v.checked]))});mountPreferences(root,api,id,next)}catch(e){result.textContent=e.message}},'primary'),result);root.replaceChildren(box);
}
export async function mountGraphWorkspace(root,api){
 let data,templates=[],tab='Workflows',q='',status='current',folder='',page=0,editing=null,def=null,detailTab='Builder',dirty=false;
 const feedback=node('p');feedback.setAttribute('role','status');
 const act=async(fn)=>{try{feedback.textContent='';await fn()}catch(e){feedback.textContent=e.message}};
 async function reload(id){data=await api('automation/graphs'+(id?'?id='+encodeURIComponent(id):''));if(id)editing=data.workflows.find(w=>w.id===id);render()}
 const op=async(operation,payload={})=>api('automation/graphs',{operation,...payload});
 const idPayload=()=>({id:editing.id,revision:editing.revision});
 const discard=()=>!dirty||confirm('Discard unsaved changes?');
 const open=async(w)=>{if(!discard())return;editing=w;def={name:w.name,description:w.description,folderId:w.folder_id,definition:JSON.parse(w.draft)};dirty=false;detailTab='Builder';await reload(w.id)};
 const newDraft=()=>{if(!discard())return;editing={};def={name:'Untitled workflow',description:'',folderId:folder,definition:{trigger:'contact.created',stage:null,actions:[]}};dirty=true;detailTab='Builder';render()};
 async function save(){const w=await op('save',{...def,...(editing.id?idPayload():{})});editing=w;dirty=false;await reload(w.id);feedback.textContent='Draft saved.';}
 const nav=(items,current,onSelect)=>{const bar=node('div',undefined,'wf-tabs');for(const s of items){const b=btn(s,()=>onSelect(s));b.classList.toggle('wf-selected',s===current);b.setAttribute('aria-pressed',String(s===current));bar.append(b)}return bar};
 function render(){
  root.replaceChildren();const heading=node('div',undefined,'section-heading');heading.append(node('h1','Automation'));root.append(heading,nav(['Workflows','Overview','Global Workflow Settings'],tab,s=>{if(discard()){editing=null;dirty=false;tab=s;render()}}),feedback);
  if(editing){editor();return}
  if(tab==='Global Workflow Settings'){const panel=node('section',undefined,'card');panel.append(node('h2','Native workflow execution'),node('p',data.settings.enabled?'Published workflows may enrol new contacts. Emails still require explicit owner approval and the existing delivery gate.':'New workflow execution is paused. Existing automations are unchanged.'),btn(data.settings.enabled?'Pause new workflows':'Enable published workflows',()=>act(async()=>{const enabled=!data.settings.enabled,confirmation=enabled?'ENABLE WORKFLOWS':'PAUSE WORKFLOWS';if(prompt('Type '+confirmation+' to confirm')!==confirmation)return;await op('settings',{enabled,confirmation});await reload()}),'primary'));root.append(panel);return}
  if(tab==='Overview'){const grid=node('div',undefined,'wf-metrics');for(const [name,value] of [['Workflows',data.workflows.length],['Published',data.workflows.filter(w=>w.status==='active').length],['Enrolled',data.workflows.reduce((n,w)=>n+w.total,0)],['Active',data.workflows.reduce((n,w)=>n+w.active,0)],['Completed',data.workflows.reduce((n,w)=>n+w.completed,0)],['Failed',data.workflows.reduce((n,w)=>n+w.failed,0)]]){const metric=node('section',undefined,'card');metric.append(node('span',name,'muted'),node('strong',String(value)));grid.append(metric)}root.append(grid);return}
  const panel=node('section',undefined,'card'),controls=node('div',undefined,'wf-controls'),search=input(q,'search');search.placeholder='Search workflows';search.oninput=()=>{q=search.value;page=0;list()};const folderSelect=select([['','All folders'],...data.folders.map(f=>[f.id,f.name])],folder);folderSelect.onchange=()=>{folder=folderSelect.value;page=0;list()};const state=select([['current','All except archived'],['draft','Draft'],['active','Published'],['paused','Paused'],['archived','Archived'],['all','All statuses']],status);state.onchange=()=>{status=state.value;page=0;list()};
  const create=select([['','Create Workflow'],['scratch','Start from Scratch'],['blueprint','Use Existing Blueprint']],'');create.onchange=()=>{const value=create.value;create.value='';if(value==='scratch')newDraft();else if(value==='blueprint'){pick.hidden=false}};
  const pick=node('div',undefined,'wf-controls');pick.hidden=true;const bp=select([['','Choose a compatible existing blueprint'],...data.blueprints.map(w=>[w.id,w.name])],'');pick.append(field('Blueprint',bp),btn('Create draft',()=>act(async()=>{if(!bp.value)throw Error('Select a blueprint');const w=await op('blueprint',{id:bp.value});await open(w)})));
  controls.append(field('Search',search),field('Folder',folderSelect),field('Status',state),btn('Create Folder',()=>act(async()=>{const name=prompt('Folder name');if(name){await op('folder',{name});await reload()}})),field('New workflow',create));panel.append(controls,pick);
  const content=node('div');panel.append(content);root.append(panel);
  function list(){const rows=data.workflows.filter(w=>(!folder||w.folder_id===folder)&&(status==='all'||status==='current'&&w.status!=='archived'||status===w.status)&&[w.name,w.description].join(' ').toLowerCase().includes(q.toLowerCase()));const max=Math.max(0,Math.ceil(rows.length/15)-1);page=Math.min(page,max);content.replaceChildren(table(['Workflow','Status','Created','Last updated','Total enrolled','Active','Completed','Failed'],rows.slice(page*15,page*15+15).map(w=>[btn(w.name,()=>act(()=>open(w))),w.status==='active'?'Published':w.status,fmt(w.created_at),fmt(w.updated_at),w.total,w.active,w.completed,w.failed])));if(!rows.length)content.append(node('p','No matching workflows. Create one to get started.','muted'));const pager=node('div',undefined,'actions');const prev=btn('Previous',()=>{page--;list()}),next=btn('Next',()=>{page++;list()});prev.disabled=page===0;next.disabled=page>=max;pager.append(prev,node('span',`${rows.length} workflows · Page ${page+1} of ${max+1}`,'muted'),next);content.append(pager)}list();
 }
 function editor(){
  const top=node('div',undefined,'section-heading');top.append(btn('Back to workflows',()=>{if(discard()){editing=null;dirty=false;render()}}),node('h2',def.name),node('span',editing.status||'draft','automation-pill'));root.append(top,nav(['Builder','Settings','Enrolment History','Execution Logs'],detailTab,s=>{detailTab=s;render()}));
  const panel=node('section',undefined,'card');root.append(panel);
  if(detailTab==='Enrolment History'||detailTab==='Execution Logs'){const isHistory=detailTab==='Enrolment History';panel.append(isHistory?table(['Contact ID','Version','State','Enrolled','Updated'],data.enrolments.map(e=>[e.contact_id,e.version,e.state,fmt(e.created_at),fmt(e.updated_at)])):table(['Time','Step','State','Reason'],data.logs.map(l=>[fmt(l.at),l.step+1,l.state,l.reason])));return}
  if(detailTab==='Settings'){
   for(const [label,key] of [['Workflow name','name'],['Description','description']]){const c=input(def[key]);c.oninput=()=>{def[key]=c.value;dirty=true};panel.append(field(label,c))}
   const f=select([['','No folder'],...data.folders.map(f=>[f.id,f.name])],def.folderId||'');f.onchange=()=>{def.folderId=f.value;dirty=true};panel.append(field('Folder',f),node('p','One enrolment per contact per published version. Workflow-generated events do not recursively enrol contacts.','muted'));
  }else{
   const canvas=node('div',undefined,'wf-canvas'),trigger=node('section',undefined,'wf-node wf-trigger');trigger.append(node('span','TRIGGER','wf-kicker'));
   const t=select(data.triggers.filter(t=>t.available).map(t=>[t.id,t.label]),def.definition.trigger);t.onchange=()=>{def.definition.trigger=t.value;def.definition.stage=null;dirty=true;render()};trigger.append(field('When this happens',t));
   if(def.definition.trigger.startsWith('opportunity.')){const st=select([['','Any stage'],...data.triggers.find(x=>x.id===def.definition.trigger).config.stage.map(s=>[s,s])],def.definition.stage||'');st.onchange=()=>{def.definition.stage=st.value||null;dirty=true};trigger.append(field('Stage',st))}
   const unsupported=data.triggers.filter(t=>!t.available).map(t=>t.label).join(', ');const details=node('details');details.append(node('summary','Unavailable triggers'),node('p',unsupported+' — producers or contact mappings not yet verified.','muted'));trigger.append(details);canvas.append(trigger);
   const actions=def.definition.actions;
   function mutate(fn){if(actions.some(a=>a.type==='condition')&&!confirm('Editing action order may reset conditional jump targets. Continue?'))return;fn();dirty=true;render()}
   function branchTargets(){for(let i=0;i<actions.length;i++)if(actions[i].type==='condition')actions[i].ifFalse=actions.length}
   function defaults(type){switch(type){case 'send_email':return {type,templateId:templates[0]?.id||''};case 'wait':return {type,minutes:5};case 'condition':return {type,value:'',ifFalse:actions.length};case 'move_stage':return {type,stage:'qualified'};case 'enable_dnd':return {type,channel:'global'};default:return {type,value:''}}}
   actions.forEach((a,i)=>{canvas.append(node('div','↓','wf-connector'));const card=node('section',undefined,'wf-node');const top=node('div',undefined,'section-heading'),tools=node('div',undefined,'actions');top.append(node('span','ACTION '+(i+1),'wf-kicker'));const up=btn('↑',()=>mutate(()=>{[actions[i-1],actions[i]]=[actions[i],actions[i-1]];branchTargets()})),down=btn('↓',()=>mutate(()=>{[actions[i+1],actions[i]]=[actions[i],actions[i+1]];branchTargets()}));up.disabled=i===0;down.disabled=i===actions.length-1;tools.append(up,down,btn('Remove',()=>mutate(()=>{actions.splice(i,1);branchTargets()})));top.append(tools);card.append(top);
    const t=select(data.actions.filter(x=>x.available).map(x=>[x.id,x.label]),a.type);t.onchange=()=>mutate(()=>{actions[i]=defaults(t.value)});card.append(field('Action',t));
    if(a.type==='send_email'){const c=select([['','Choose template'],...templates.map(t=>[t.id,t.name])],a.templateId);c.onchange=()=>{a.templateId=c.value;delete a.templateVersion;dirty=true};card.append(field('Marketing template',c))}
    if(['add_tag','remove_tag','update_contact','condition'].includes(a.type)){const c=input(a.value);c.oninput=()=>{a.value=c.value;dirty=true};card.append(field(a.type==='update_contact'?'New name':'Tag',c))}
    if(a.type==='wait'){const c=input(a.minutes,'number');c.min=1;c.max=129600;c.oninput=()=>{a.minutes=Number(c.value);dirty=true};card.append(field('Delay (minutes)',c))}
    if(a.type==='move_stage'){const c=select(['new','qualified','consultation','proposal','won'].map(s=>[s,s]),a.stage);c.onchange=()=>{a.stage=c.value;dirty=true};card.append(field('Target stage (last action only)',c))}
    if(a.type==='enable_dnd'){const c=select([['global','All channels'],['email','Email'],['sms','SMS']],a.channel);c.onchange=()=>{a.channel=c.value;dirty=true};card.append(field('Suppress',c))}
    if(a.type==='condition'){const c=select(Array.from({length:actions.length-i},(_,n)=>{const idx=i+n+1;return [String(idx),idx===actions.length?'End workflow':'Action '+(idx+1)]}),String(a.ifFalse));c.onchange=()=>{a.ifFalse=Number(c.value);dirty=true};card.append(node('p','If yes: continue to next action.','muted'),field('If no: jump to',c))}
    canvas.append(card);
   });
   canvas.append(node('div','↓','wf-connector'),btn('+ Add action',()=>mutate(()=>{actions.push(defaults('add_tag'));branchTargets()}),'outline'),node('p','End workflow','muted'));panel.append(canvas);
  }
  const controls=node('div',undefined,'actions wf-controls');if(editing.status!=='archived')controls.append(btn('Save draft',()=>act(save),'primary'));
  if(editing.id&&editing.status!=='archived'){for(const [label,operation] of [['Test','test'],['Duplicate','duplicate'],['Pause','pause'],['Archive','archive'],['Publish','publish']])controls.append(btn(label,()=>act(async()=>{
   if(dirty)throw Error('Save the draft before continuing.');
   if(operation==='publish'&&prompt('Type PUBLISH to publish the saved version')!=='PUBLISH')return;
   if(['pause','archive'].includes(operation)&&!confirm(label+' this workflow and cancel pending actions?'))return;
   const r=await op(operation,{...idPayload(),confirmation:operation==='publish'?'PUBLISH':undefined});
   if(operation==='test'){feedback.textContent='Synthetic preview — no delivery: '+r.steps.map(s=>s.type+(s.preview?' ('+s.preview.subject+')':'')).join(' → ');return}
   if(operation==='duplicate'){await open(r);return}await reload(editing.id);feedback.textContent=label+' complete.';
  }),operation==='publish'?'primary':'outline'))}
  panel.append(controls);if(editing.status==='archived')panel.append(node('p','Archived workflows are read-only.','muted'));
 }
 templates=(await api('marketing/templates')).templates;await reload();
}
