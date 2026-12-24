async function marketingStats(area, api) {
  const types={all:'All campaigns',email:'Email campaigns',workflow:'Workflows',sequence:'Email sequences'};
  const metrics={sent:'Emails sent',delivered:'Confirmed delivered',bounced:'Bounced',unsubscribed:'Unsubscribes',
    complaints:'Spam complaints',openRate:'Unique open rate',clickRate:'Unique click rate'};
  const DAY=86400000, today=Date.now(), iso=t=>new Date(t).toISOString().slice(0,10);
  const date=d=>new Date(d).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'});
  const fmt=(v,key)=>v==null?'Unavailable':key.endsWith('Rate')?v.toFixed(1)+'%':v.toLocaleString('en-GB');
  const params=new URLSearchParams(location.search);
  let active=params.get('campaign')||'', selected='sent', latest=0;
  function node(tag,text,cls) {
    const el=document.createElement(tag);
    if(text!=null)el.textContent=text;
    if(cls)el.className=cls;
    return el;
  }
  function button(text,fn,cls='outline') {
    const b=node('button',text,cls);
    b.type='button'; b.onclick=fn;
    return b;
  }
  function select(options){
    const s=node('select');
    for(const [key,label] of Object.entries(options))s.add(new Option(label,key));
    return s;
  }
  function field(label,control){
    const item=node('label',label);item.append(control);return item;
  }
  function table(headers,rows,caption){
    const wrap=node('div',null,'ms-scroll');
    wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label',caption);
    const grid=node('table'),head=node('thead'),tr=node('tr'),body=node('tbody');
    for(const h of headers){const th=node('th',h);th.scope='col';tr.append(th)}
    head.append(tr);grid.append(head,body);
    for(const row of rows){
      const line=node('tr');
      for(const value of row){const cell=node('td');cell.append(value);line.append(cell)}
      body.append(line);
    }
    wrap.append(grid);return wrap;
  }
  const filters=node('form',null,'ms-filters'),kind=select(types),period=select({
    '7':'Last 7 days','30':'Last 30 days','90':'Last 90 days',custom:'Custom dates'
  });
  kind.value=Object.hasOwn(types,params.get('type'))?params.get('type'):'all';
  period.value='30';
  const from=node('input'),to=node('input');
  for(const input of [from,to]){input.type='date';input.required=true}
  function preset(){
    if(period.value!=='custom'){
      from.value=iso(today-(Number(period.value)-1)*DAY); to.value=iso(today);
    }
  }
  preset();
  const apply=node('button','Apply','primary'); apply.type='submit';
  filters.append(field('Period',period),field('From · UTC',from),field('To · UTC',to),field('Campaign type',kind),apply);
  const status=node('p',null,'ms-status'),content=node('div',null,'ms-content');
  status.setAttribute('role','status');
  area.replaceChildren(filters,status,content);

  async function refresh(){
    const request=++latest;
    status.textContent='Loading email statistics…'; content.replaceChildren();
    try{
      const result=await api('marketing/statistics?'+new URLSearchParams({from:from.value,to:to.value,type:kind.value,campaign:active}));
      if(request!==latest)return;
      status.textContent='';
      draw(result);
    }catch(e){if(request===latest)status.textContent=e.message||'Unable to load email statistics.'}
  }
  filters.onsubmit=e=>{e.preventDefault();refresh()};
  period.onchange=()=>{preset();if(period.value==='custom')from.focus();else refresh()};
  from.onchange=to.onchange=()=>{period.value='custom'};
  kind.onchange=()=>{active='';refresh()};

  function draw(result){
    content.replaceChildren();
    if(active){
      const scope=node('div',null,'ms-head');
      scope.append(node('strong',result.emails[0]?.title||'Selected campaign'),
        button('Clear campaign filter',()=>{active='';refresh()}));
      content.append(scope);
    }
    const heading=node('div',null,'ms-head');
    heading.append(node('h3','Email performance'),node('span','Compared with '+date(result.previousFrom)+' – '+date(result.previousTo)));
    const cards=node('div',null,'ms-cards');
    const section=node('section',null,'card ms-panel'),title=node('div',null,'ms-head');
    const choose=select(metrics),plot=node('div');
    choose.value=selected;
    title.append(node('h3','Performance trend'),field('Metric',choose));
    section.append(title,plot);
    const ranking=node('section',null,'card ms-panel');
    for(const [key,name] of Object.entries(metrics)){
      const v=result.current[key],p=result.previous[key];
      const card=button('',()=>{choose.value=key;update()},'ms-card');
      card.dataset.metric=key;
      const value=node('strong',v===null?'—':fmt(v,key));
      let delta='Unavailable';
      if(v!==null && p!==null){
        const change=v-p;
        delta=(change>0?'+':'')+(key.endsWith('Rate')?change.toFixed(1)+' pp':change.toLocaleString('en-GB'))+' vs '+fmt(p,key);
      }else if(v!==null)delta='No comparison';
      card.append(node('span',name),value,node('small',delta));
      cards.append(card);
    }
    content.append(heading,cards,node('p','Sent counts recorded provider acceptance. Delivery and engagement need separate provider evidence. A dash indicates unavailable data.','ms-note'),section,ranking);
    const definitions=node('details',null,'ms-info');
    definitions.append(node('summary','Metric definitions and coverage'),
      node('p','Each campaign step or workflow email counts once per sending job. Dates refer to recorded acceptance in UTC. Drafts, tests, unconfirmed attempts and personal inbox messages are excluded. Workflow totals include billing and booking emails. Bulk actions are unsupported.'),
      node('p','Confirmed delivery, bounce, unsubscribe and complaint counts require explicit outcome data. Unique rates count each delivered email with an open or click once and divide by confirmed deliveries. Missing evidence or an empty denominator leaves the rate unavailable. Changes in rates use percentage points (pp).'));
    content.append(definitions);
    choose.onchange=update;
    function update(){
      selected=choose.value;
      for(const card of cards.children)card.setAttribute('aria-pressed',String(card.dataset.metric===selected));
      ranking.replaceChildren(node('h3','Top-performing emails'));
      const rows=result.emails.filter(e=>e[selected]!==null)
        .sort((a,b)=>a[selected]-b[selected]||b.sent-a.sent);
      const ascending=['bounced','complaints','unsubscribed'].includes(selected);
      if(!ascending)rows.sort((a,b)=>b[selected]-a[selected]||b.sent-a.sent);
      const columns=[...new Set(['sent','delivered','openRate','clickRate',selected])];
      if(rows.length){
        ranking.append(node('p','Ranked by '+metrics[selected].toLowerCase()+(ascending?' · lowest first':' · highest first')+' · Select a title to inspect its campaign.','ms-note'));
        ranking.append(table(['Email','Last sent (UTC)','Type',...columns.map(k=>metrics[k])],rows.slice(0,20).map(e=>[
          button(e.title,()=>{active=e.id;kind.value=e.kind;refresh();filters.scrollIntoView({block:'start'})},'text-button'),
          date(e.lastSent),types[e.kind],...columns.map(k=>fmt(e[k],k))
        ]),'Top 20 emails'));
      }else ranking.append(node('p',result.current.sent?'No verified ranking for this metric.':'No recorded sends in this period.','ms-note'));
      plot.replaceChildren();
      if(!result.daily.some(d=>d.current[selected]!=null||d.previous[selected]!=null)){
        plot.append(node('p','Trend unavailable. No verified data for this metric.','ms-empty'));
        return;
      }
      if(!result.current.sent&&!result.previous.sent){
        plot.append(node('p','No recorded sends in either period. Try a different date range or campaign type.','ms-empty'));
        return;
      }
      const visible=Object.keys(types).filter(k=>k!=='all'&&(result.type==='all'||result.type===k));
      const series=[
        ['Current',d=>d.current[selected],'current'],['Previous',d=>d.previous[selected],'previous']
      ];
      if(visible.length>1)for(const k of visible){
        if(result.daily.some(d=>d.byType[k].sent))series.push([types[k],d=>d.byType[k][selected],k]);
      }
      const legend=node('div',null,'ms-legend');
      for(const [name,,key] of series)legend.append(node('span',name,'ms-'+key));
      plot.append(legend,graph(result.daily,series));
      const data=node('details',null,'ms-info');
      data.append(node('summary','Daily values · '+metrics[selected]),table(
        ['Day','Comparison day',...series.map(s=>s[0])],
        result.daily.map(d=>[d.date,d.priorDate,...series.map(([,value])=>fmt(value(d),selected))]),'Daily email performance'));
      plot.append(data);
    }
    update();
  }
  function graph(days,series){
    function svg(tag,attrs,text){
      const e=document.createElementNS('http://www.w3.org/2000/svg',tag);
      for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);
      if(text)e.textContent=text;
      return e;
    }
    const box=node('div',null,'ms-chart');
    const root=svg('svg',{viewBox:'0 0 760 210',role:'img','aria-label':metrics[selected]+' by UTC day. Exact values follow in the daily table.'});
    const maximum=Math.max(1,...series.flatMap(([,pick])=>days.map(pick)));
    const cap=selected.endsWith('Rate')?100:4*Math.ceil(maximum/4);
    const x=i=>days.length===1?398:58+i*670/(days.length-1),y=v=>170-150*v/cap;
    for(let i=0;i<=4;i++){
      const tick=i*cap/4;
      root.append(svg('line',{x1:58,x2:728,y1:y(tick),y2:y(tick),stroke:'var(--line)'}),
        svg('text',{x:49,y:y(tick)+4,'text-anchor':'end'},String(tick)+(selected.endsWith('Rate')?'%':'')));
    }
    const step=Math.max(1,Math.ceil((days.length-1)/6));
    for(let i=0;i<days.length;i+=step){
      root.append(svg('text',{x:x(i),y:196,'text-anchor':'middle'},new Date(days[i].date).toLocaleDateString('en-GB',{month:'short',day:'numeric',timeZone:'UTC'})));
    }
    for(const [name,pick,key] of series){
      const group=svg('g',{class:'ms-'+key});
      let path='',move=true;
      days.forEach((d,i)=>{
        const v=pick(d);
        if(v===null){move=true;return}
        path+=(move?'M':'L')+x(i)+' '+y(v)+' ';
        move=false;
        const point=svg('circle',{cx:x(i),cy:y(v),r:days.length>40?1.5:3,fill:'currentColor'});
        point.append(svg('title',{},name+' · '+(key==='previous'?d.priorDate:d.date)+' · '+fmt(v,selected)));
        group.append(point);
      });
      group.prepend(svg('path',{d:path,fill:'none',stroke:'currentColor','stroke-width':2.5}));
      root.append(group);
    }
    box.append(root);
    return box;
  }
  await refresh();
}
