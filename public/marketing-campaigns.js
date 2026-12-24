// Campaigns shares the same owner API, templates, consent records and workflow editor.
async function marketingCampaigns(area, api) {
  const node = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text != null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const group = (cls, ...children) => {
    const n = node('div', null, cls);
    n.append(...children);
    return n;
  };
  const field = (text, control) => {
    const label = node('label', text, 'mc-field');
    control.setAttribute('aria-label',text);
    label.append(control);
    return label;
  };
  const input = (type, value='') => Object.assign(node('input'), {type, value});
  const select = (choices, value) => {
    const n = node('select');
    for (const [key,label] of choices) n.add(new Option(label,key));
    if (value != null) n.value = value;
    return n;
  };
  const link = (text, href, cls='outline') => Object.assign(node('a',text,cls),{href});
  const workflowLink = (id='new') => '/admin/automation?'+new URLSearchParams({workflow:id});
  const kinds = {email:'Email campaign', sequence:'Email sequence', workflow:'Workflow email'};
  const title = s => s[0].toUpperCase()+s.slice(1);
  const display = c => [c.name, c.email].filter(Boolean).join(' · ') || 'Contact without email';
  const dateTime = ms => new Date(ms).toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'});
  const dateKey = ms => {
    const d=new Date(ms);
    return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
  };
  const notice = node('p',null,'mc-note');
  notice.setAttribute('role','status');
  function message(text='', failed=false) {
    notice.textContent = text;
    notice.classList.toggle('error',failed);
    if (failed) notice.scrollIntoView({block:'nearest'});
  }
  let busy=false;
  function button(text, fn, cls='outline') {
    const b=node('button',text,cls);
    b.type='button';
    b.onclick=async()=>{
      if (busy) return;
      busy=true;
      b.disabled=true;
      message();
      try { await fn(); }
      catch(e) { message(e.message, true); }
      finally { busy=false; b.disabled=false; }
    };
    return b;
  }
  const endpoint='marketing/campaigns';
  const post=data=>api(endpoint,data);
  let data, library, draft, dirty=false;
  area.canLeave=()=>!busy&&(!dirty||confirm('Discard unsaved campaign changes?'));
  const filters=group('mc-filters'), content=group('mc-content'), tools=group('mc-tools');
  const count=node('span','','mc-count');
  const search=input('search');
  search.placeholder='Search titles';
  const kind=select([['','All types'],...Object.entries(kinds)]);
  const state=select([['','All statuses'],...['draft','scheduled','running','active','paused','completed','cancelled','failed','archived'].map(s=>[s,title(s)])]);
  const from=input('date'), to=input('date');
  const reset=()=>{for(const n of [search,kind,state,from,to])n.value='';};
  const newButton=button('Create campaign',()=>openEditor(), 'primary');
  const back=button('Back to campaigns',()=>{
    if (!dirty || confirm('Discard unsaved campaign changes?')) showList();
  });
  const heading=node('h2','Campaigns');
  const toolbar=group('mc-toolbar',group('mc-row',heading,count),group('mc-row',
    button('Smart Lists',()=>showTools('list')),button('Permissions',()=>showTools('permission')),newButton,back));
  filters.append(field('Search',search),field('Type',kind),field('Status',state),field('From',from),field('Through',to),
    button('Reset',()=>{reset();renderRows();},'text-button'));
  for (const control of [search,kind,state,from,to]) control.oninput=()=>renderRows();
  async function refresh(){
    [data,library]=await Promise.all([api(endpoint),api('marketing/templates')]);
  }
  function showList(){
    draft=null;
    dirty=false;
    filters.hidden=newButton.hidden=count.hidden=false;
    back.hidden=true;
    heading.textContent='Campaigns';
    tools.replaceChildren();
    renderRows();
  }

  async function action(c, operation, extras={}) {
    const workflow=c.kind==='workflow';
    if (operation!=='duplicate') {
      const note=workflow?' Queued workflow jobs will not resume.':'';
      const when=operation==='schedule'?' for '+dateTime(extras.executeAt)+'? Eligible recipients will be checked again.':'?';
      if (!confirm(title(operation)+' “'+c.title+'”'+when+note)) return;
    }
    const result=workflow
      ? await api('automation/action',{id:c.id,operation,expectedRevision:c.revision})
      : await post({action:operation,id:c.id,revision:c.revision,...extras});
    await refresh();
    if(operation==='duplicate'){
      reset();
      const copy=data.campaigns.find(row=>row.id===result.id);
      if(copy&&!workflow){openEditor(copy);message('Draft copy created.');return;}
    }
    showList();
    message(operation==='duplicate'?'Workflow copied as a draft.':'Campaign updated. Review queued emails in Automation.');
  }

  function renderRows(){
    const q=search.value.trim().toLowerCase();
    const rows=data.campaigns.filter(c=>{
      const date=c.executeAt||c.createdAt;
      return (!kind.value||c.kind===kind.value)&&(!state.value||c.status===state.value)
        &&(!q||c.title.toLowerCase().includes(q))
        &&(!from.value||date&&dateKey(date)>=from.value)&&(!to.value||date&&dateKey(date)<=to.value);
    });
    count.textContent=rows.length+' of '+data.campaigns.length;
    content.replaceChildren();
    if(from.value&&to.value&&from.value>to.value){content.append(node('p','Choose an end date on or after the start date.','error'));return;}
    if(!rows.length){content.append(node('p',data.campaigns.length?'No campaigns match these filters.':'Create your first email campaign or sequence.','mc-empty'));return;}
    const table=node('table',null,'mc-table'), head=table.createTHead().insertRow();
    for(const text of ['Campaign','Status','Execution','Recipients','Sent','Actions']){
      const th=node('th',text);th.scope='col';head.append(th);
    }
    const body=table.createTBody();
    for(const c of rows){
      const row=body.insertRow(), workflow=c.kind==='workflow';
      const add=(label,...children)=>{
        const td=row.insertCell();td.dataset.label=label;td.append(...children);
      };
      const name=workflow?link(c.title,workflowLink(c.id),'mc-name'):button(c.title,()=>openEditor(c),'mc-name');
      add('Campaign',name,node('small',kinds[c.kind]||c.kind));
      add('Status',node('span',title(c.status),'mc-pill mc-'+c.status));
      add('Execution',workflow?'On trigger':c.executeAt?dateTime(c.executeAt):'Unscheduled',
        ...(workflow&&c.executeAt?[node('small','Activated '+dateTime(c.executeAt))]:[]),
        ...(!c.executeAt&&c.createdAt?[node('small','Created '+dateTime(c.createdAt))]:[]));
      add('Recipients',String(c.recipients??'—'));
      add('Sent',link(String(c.sent??'—'),'/admin/marketing?'+new URLSearchParams({campaign:c.id,type:c.kind}),'mc-metric'));
      row.lastElementChild.firstChild.setAttribute('aria-label','View statistics for '+c.title+' · '+(c.sent??'unavailable')+' sent');
      const ops=group('mc-row');
      if(workflow)ops.append(link('Open',workflowLink(c.id),'text-button'));
      else ops.append(button(c.status==='draft'?'Edit':'View',()=>openEditor(c),'text-button'));
      const actions=['duplicate'];
      if(workflow?c.status==='active':['scheduled','running'].includes(c.status))actions.push('pause');
      if(!workflow&&c.status==='paused')actions.push('resume');
      if(!workflow&&['scheduled','running','paused'].includes(c.status))actions.push('cancel');
      for(const op of actions)ops.append(button(title(op),()=>action(c,op),'text-button'));
      add('Actions',ops);
    }
    content.append(group('mc-scroll',table),node('p','Dates use local time and fall back to creation date for unscheduled emails. Select a sent count to view performance.','mc-help'));
  }

  function showTools(mode){
    const listing=mode==='list';
    const close=()=>tools.replaceChildren();
    const fields=group('mc-grid');
    tools.replaceChildren(group('mc-toolbar',node('h3',listing?'Smart Lists':'Email permission'),button('Close',close,'text-button')),fields);
    const name=input('text'),tag=input('text'),phrase=input('search');
    for(const n of [name,tag,phrase])n.maxLength=100;
    const stage=select([['','Any stage'],...['new','qualified','consultation','proposal','won','lost'].map(s=>[s,title(s)])]);
    const contact=select([['','Choose a contact'],...data.contacts.map(c=>[c.id,display(c)])]);
    const decision=select([['','Choose a decision'],['allow','Allow marketing'],['deny','Opt out']]);
    const evidence=input('text');evidence.maxLength=500;
    if(listing){
      fields.append(field('List name',name),field('Tag',tag),field('Opportunity stage',stage),field('Name or email contains',phrase));
      tools.append(node('p','Contacts must match all specified rules. Consent and exclusions are applied separately.','mc-help'));
      if(data.lists.length){
        const list=group('mc-row');
        for(const l of data.lists)list.append(node('span',l.name+' ('+l.count+') · '+[l.tag,l.stage,l.search].filter(Boolean).join(' / '),'mc-pill'));
        tools.append(list);
      }
    }else fields.append(field('Contact',contact),field('Decision',decision),field('Evidence or source',evidence));
    tools.append(button(listing?'Save Smart List':'Record decision',async()=>{
      if(listing){
        if(!name.value.trim()||![tag.value,stage.value,phrase.value].some(v=>v.trim()))throw Error('Enter a list name and at least one rule.');
        await post({action:'list',name:name.value.trim(),tag:tag.value.trim(),stage:stage.value,search:phrase.value.trim()});
      }else{
        if(!contact.value||!decision.value||!evidence.value.trim())throw Error('Choose a contact, decision and evidence.');
        await api('growth/permission',{contactId:contact.value,permitted:decision.value==='allow',evidence:evidence.value.trim()});
      }
      data=await api(endpoint);
      close();
      if(draft)openEditor(draft,dirty);
      else renderRows();
      message(listing?'Smart List saved.':'Permission recorded. Preview recipients again.');
    },'primary'));
  }

  function openEditor(c={}, changed=false){
    draft={kind:'email',title:'',steps:[],contactIds:[],listIds:[],excludeIds:[],excludeListIds:[],...structuredClone(c)};
    const locked=!!draft.status&&draft.status!=='draft';
    dirty=changed;
    filters.hidden=newButton.hidden=count.hidden=true;
    back.hidden=false;
    heading.textContent=locked?'Campaign details':draft.id?'Edit campaign':'Create campaign';
    tools.replaceChildren();
    const editor=group('mc-stack'), inputs=node('fieldset',null,'mc-stack');
    inputs.disabled=locked;
    const type=select(Object.entries(kinds),draft.kind);
    const name=input('text',draft.title);name.maxLength=200;
    const steps=group('mc-stack'), audience=group('mc-stack'), preview=group('mc-preview');
    const timing=group('mc-row');
    const save=button('Save draft',async()=>{
      if (!draft.title.trim()) throw Error('Name this campaign before saving.');
      if(draft.steps.some(step=>!step.templateId))throw Error('Choose a template for each email or remove empty steps.');
      const result=await post({action:'save',id:draft.id,revision:draft.revision,title:draft.title,kind:draft.kind,
        steps:draft.steps.map(({templateId,delayMinutes})=>({templateId,delayMinutes})),...selection(),subject:draft.subject,body:draft.body});
      await refresh();
      const saved=data.campaigns.find(row=>row.id===result.id);
      if(!saved)throw Error('Draft saved. Reload campaigns to continue.');
      openEditor(saved);
      message('Draft saved. No emails sent.');
    },'primary');
    const selection=()=>Object.fromEntries(['listIds','contactIds','excludeIds','excludeListIds'].map(key=>[key,draft[key]]));
    let generation=0;
    function mark(){
      dirty=true;
      generation++;
      preview.replaceChildren();
      timing.replaceChildren();
    }
    name.oninput=()=>{draft.title=name.value;mark();};
    type.onchange=()=>{
      if(type.value==='workflow'){
        type.value=draft.kind;
        if(!dirty||confirm('Discard changes and create a workflow email in Automation?'))location.assign(workflowLink());
        return;
      }
      if(type.value==='email'&&draft.steps.length>1){
        if(!confirm('Keep only the first email?')){type.value=draft.kind;return;}
        draft.steps.length=1;
      }
      draft.kind=type.value;mark();renderSteps();
    };
    const folderName=id=>library.folders?.find(f=>f.id===id)?.name||'Unfiled';
    const templates=library.templates.filter(t=>t.kind==='marketing');
    function renderSteps(){
      const sequence=draft.kind==='sequence';
      steps.replaceChildren(node('h3',sequence?'Email steps':'Email template'));
      if(sequence&&!locked)steps.append(node('p','Choose at least two emails. The first starts at the scheduled time. Set the following delays in minutes.','mc-help'));
      if(!locked&&!templates.length)steps.append(node('p','Create a marketing template in Templates to schedule an email. You can still save a draft.','mc-help'));
      if(!draft.steps.length&&(draft.subject||draft.body)){
        const subject=input('text',draft.subject||''), body=node('textarea');body.value=draft.body||'';body.rows=4;
        subject.oninput=()=>{draft.subject=subject.value;mark();};
        body.oninput=()=>{draft.body=body.value;mark();};
        steps.append(node('p','Choosing a template replaces this original copy when you save. Copy it into Templates first if needed.','mc-help'),field('Original subject',subject),field('Original body',body));
      }
      draft.steps.forEach((step,i)=>{
        if(locked){
          const text=node('details',null,'mc-copy');
          text.append(node('summary','Email '+(i+1)+' · '+(step.pinned?.name||'Pinned template')+' · v'+step.version+
            (i?' · '+step.delayMinutes+' min after previous email':'')));
          if(step.pinned)text.append(node('strong',step.pinned.subject),node('p',step.pinned.body));
          else text.append(node('p','Version preview unavailable.'));
          steps.append(group('mc-step',text));
          return;
        }
        const menu=select([['','Select marketing template']]);
        const groups=new Map();
        for(const tpl of templates){
          const groupName=folderName(tpl.folder_id);
          if(!groups.has(groupName)){
            const groupNode=node('optgroup');groupNode.label=groupName;menu.append(groupNode);groups.set(groupName,groupNode);
          }
          groups.get(groupName).append(new Option(tpl.name+' · v'+tpl.version,tpl.id));
        }
        if(step.templateId&&!templates.some(t=>t.id===step.templateId))
          menu.add(new Option('Unavailable template',step.templateId));
        menu.value=step.templateId;
        const text=node('details',null,'mc-copy');
        function sample(){
          const tpl=templates.find(t=>t.id===menu.value);
          text.hidden=!tpl;
          if(tpl)text.replaceChildren(node('summary','Preview template'),node('strong',tpl.subject),node('p',tpl.body));
        }
        sample();
        menu.onchange=()=>{step.templateId=menu.value;mark();sample();};
        const row=group('mc-row',field('Email '+(i+1),menu));
        if(i){
          const delay=input('number',step.delayMinutes);
          delay.min=1;delay.max=129600;
          delay.oninput=()=>{step.delayMinutes=Number(delay.value);mark();};
          row.append(field('Wait after prior step (minutes)',delay));
        }
        const move=offset=>{
          const other=draft.steps[i+offset];
          [step.templateId,other.templateId]=[other.templateId,step.templateId];
          mark();renderSteps();
        };
        if(i)row.append(button('Move up',()=>move(-1),'text-button'));
        if(i+1<draft.steps.length)row.append(button('Move down',()=>move(1),'text-button'));
        row.append(button('Remove',()=>{
          draft.steps.splice(i,1);
          if(draft.steps.length)draft.steps[0].delayMinutes=0;
          mark();renderSteps();
        },'text-button'));
        steps.append(group('mc-step',row,text));
      });
      if(!locked&&draft.steps.length<(sequence?20:1)){
        steps.append(group('mc-row',button(draft.steps.length?'Add step':'Add email',()=>{
          draft.steps.push({templateId:'',delayMinutes:draft.steps.length?1440:0});mark();renderSteps();
        })));
      }
    }
    function selector(label,items,include,exclude,format){
      const section=group('mc-picker');
      const term=input('search');term.placeholder='Find '+label.toLowerCase();
      const list=group('mc-picks'),summary=node('small');
      const summarize=()=>{summary.textContent=draft[include].length+' included · '+draft[exclude].length+' excluded';};
      const choices=items.map(item=>{
        const text=format(item);
        const decision=select([['','Neither'],['include','Include'],['exclude','Exclude']],
          draft[exclude].includes(item.id)?'exclude':draft[include].includes(item.id)?'include':'');
        decision.setAttribute('aria-label',text);
        decision.onchange=()=>{
          for(const key of [include,exclude])draft[key]=draft[key].filter(id=>id!==item.id);
          if(decision.value)draft[decision.value==='include'?include:exclude].push(item.id);
          summarize();mark();
        };
        const row=group('mc-choice',node('span',text),decision);
        list.append(row);
        return {row,text:text.toLowerCase()};
      });
      if(!items.length)list.append(node('p','No '+label.toLowerCase()+' yet.','mc-help'));
      term.oninput=()=>{for(const choice of choices)choice.row.hidden=!choice.text.includes(term.value.trim().toLowerCase());};
      summarize();
      section.append(field(label,term),summary,list);
      return section;
    }
    function schedule(){
      if(locked||!draft.id||dirty||draft.steps.length<(draft.kind==='sequence'?2:1))return;
      const when=input('datetime-local');
      timing.replaceChildren(field('Execution date and time (local)',when),button('Schedule',async()=>{
        const executeAt=Date.parse(when.value);
        if(!Number.isFinite(executeAt)||executeAt<=Date.now())throw Error('Choose a future date and time.');
        if(dirty)throw Error('Save changes and refresh your preview.');
        await action(c,'schedule',{executeAt});
      },'primary'));
    }
    const previewAudience=button('Preview recipients',async()=>{
      const version=generation;
      const result=await post({action:'preview',...selection()});
      if(version!==generation)return;
      const details=node('details');
      details.append(node('summary',result.eligible.length+' eligible · '+result.excluded.length+' excluded'));
      const contacts=new Map(data.contacts.map(item=>[item.id,display(item)]));
      const list=group('mc-picks');
      for(const item of [...result.eligible,...result.excluded]){
        list.append(node('p',(contacts.get(item.contactId)||'Unavailable contact')+' · '+(item.reason||'Eligible')));
      }
      details.append(list);
      preview.replaceChildren(details);
      if(result.eligible.length)schedule();
    });
    audience.append(node('h3','Recipients'),
      node('p','Use Smart Lists and individual contacts together. Exclusions take priority. Duplicate addresses, opt-outs and missing consent are suppressed.','mc-help'),
      group('mc-audience',selector('Smart Lists',data.lists,'listIds','excludeListIds',l=>l.name+' ('+l.count+')'),
        selector('Contacts',data.contacts,'contactIds','excludeIds',display)));
    inputs.append(group('mc-grid',field('Campaign type',type),field('Campaign name',name)),steps,audience);
    renderSteps();
    editor.append(inputs);
    if(locked)editor.append(node('p',title(c.status)+' · '+(c.executeAt?dateTime(c.executeAt):'Unscheduled')+' · '+(c.sent??'—')+' sent'));
    else editor.append(node('p','Save your draft and preview eligible recipients to schedule. Each email requires individual approval in Automation.','mc-help'));
    editor.append(group('mc-row',...(locked?[]:[save]),previewAudience,link('Review jobs','/admin/automation','text-button')),preview,timing);
    content.replaceChildren(editor);
    if(!locked)name.focus({preventScroll:true});
  }

  await refresh();
  area.replaceChildren(group('card mc-panel',toolbar,tools,notice,filters,content));
  showList();
}
