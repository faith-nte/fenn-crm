import {tagsEqual,validateRules,matchesRules} from './contact-management.mjs';
import {communicationAllowed} from './communication-policy.mjs';
// Campaigns select audiences and reserve ordered native actions. Only the
// existing CRM automation processor can approve or deliver a reserved action.
import {randomUUID,createHash} from 'node:crypto';
import {atomic} from './store.mjs';
import {STAGES} from './growth.mjs';
import {enqueue} from './native-outbox.mjs';
import {audit,renderTemplate,templateVersion} from './marketing-automation.mjs';

const MIN=60000, PARKED=Number.MAX_SAFE_INTEGER;
const fail=message=>{throw Error(message)};
const text=(s,n)=>typeof s==='string' && s.trim() && s.length<=n ? s.trim() : fail('Missing or invalid campaign text');
const optional=(s,n)=>s==null||s===''?'':text(s,n);
const lower=s=>String(s??'').trim().toLowerCase();
const hash=email=>createHash('sha256').update(lower(email)).digest('hex');
function parsed(value,fallback){try{return JSON.parse(value)}catch{return fallback}}

export function migrateCampaigns(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS marketing_lists(
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      tag TEXT NOT NULL, stage TEXT NOT NULL, search TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS marketing_list_rules(
      list_id TEXT PRIMARY KEY REFERENCES marketing_lists(id) ON DELETE CASCADE,
      definition TEXT NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS marketing_campaigns(
      id TEXT PRIMARY KEY REFERENCES campaign_drafts(id),
      kind TEXT NOT NULL CHECK(kind IN ('email','sequence')), revision INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('draft','scheduled','running','paused','completed','failed','cancelled')),
      audience TEXT NOT NULL, steps TEXT NOT NULL, execute_at INTEGER, started_at INTEGER, recipient_count INTEGER);
    CREATE INDEX IF NOT EXISTS marketing_campaign_due ON marketing_campaigns(status,execute_at);
    CREATE TABLE IF NOT EXISTS marketing_dispatch(
      event_id TEXT PRIMARY KEY REFERENCES native_outbox(id),
      campaign_id TEXT NOT NULL REFERENCES marketing_campaigns(id), contact_id TEXT NOT NULL REFERENCES contacts(id),
      recipient_hash TEXT NOT NULL, step INTEGER NOT NULL, due_at INTEGER NOT NULL,
      UNIQUE(campaign_id,contact_id,step), UNIQUE(campaign_id,recipient_hash,step));
    CREATE VIEW IF NOT EXISTS marketing_sends AS
      SELECT j.id,x.campaign_id,d.title||CASE m.kind WHEN 'sequence' THEN ' · Step '||x.step ELSE '' END AS title,
        m.kind,j.next_at AS sent_at,x.step,j.state AS status
      FROM marketing_dispatch x JOIN crm_automation_jobs j ON j.event_id=x.event_id
      JOIN campaign_drafts d ON d.id=x.campaign_id JOIN marketing_campaigns m ON m.id=d.id
      WHERE j.trigger='marketing.step' AND j.state='sent';
  `);
}

function contacts(db){
  const archiveColumn=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='contact_details'").get()?"(SELECT archived_at FROM contact_details WHERE contact_id=c.id)":'NULL';
  return db.prepare(`SELECT c.id,c.name,c.email,c.tags,c.archive,p.permitted,${archiveColumn} AS archivedAt,
    (SELECT group_concat(DISTINCT stage) FROM opportunities WHERE contact_id=c.id) AS stages
    FROM contacts c LEFT JOIN marketing_permissions p ON p.contact_id=c.id ORDER BY c.id`).all();
}
function readLists(db){
  return db.prepare('SELECT l.*,r.definition,coalesce(r.revision,0) revision FROM marketing_lists l LEFT JOIN marketing_list_rules r ON r.list_id=l.id ORDER BY l.name COLLATE NOCASE').all()
   .map(({definition,...l})=>definition?{...l,stage:'',tree:validateRules(JSON.parse(definition))}:l);
}
function matches(db,c,l){
  if(l.tree)return matchesRules(db,c.id,l.tree);
  if(c.archivedAt)return false;
  if(l.stage && !String(c.stages??'').split(',').includes(l.stage))return false;
  if(l.search && ![c.name,c.email].some(s=>lower(s).includes(lower(l.search))))return false;
  if(!l.tag)return true;
  const tags=parsed(c.tags,[]);
  return Array.isArray(tags)&&tags.some(x=>tagsEqual(db,x,l.tag));
}
function selection(db,input){
  const audience={};
  for(const k of ['contactIds','listIds','excludeIds','excludeListIds']){
    const a=input[k]??[];
    if(!Array.isArray(a)||a.length>1000)fail('Invalid audience');
    audience[k]=[...new Set(a.map(s=>text(s,160)))];
    const table=k==='contactIds'||k==='excludeIds'?'contacts':'marketing_lists';
    const exists=db.prepare('SELECT 1 FROM '+table+' WHERE id=?');
    if(audience[k].some(id=>!exists.get(id)))fail('Contact or Smart List missing');
  }
  return audience;
}

function decision(db,c,addressCount,excluded){
  const email=lower(c.email);
  if(excluded)return 'excluded';
  if(c.archivedAt)return 'archived';
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return 'invalid-email';
  if(addressCount!==1)return 'ambiguous-address';
  const flags=c.archive?parsed(c.archive,null):{};
  if(!flags||typeof flags!=='object'||Array.isArray(flags)||flags.dnd||flags.doNotDisturb)return 'do-not-disturb-or-unknown';
  if(c.permitted!==1)return c.permitted===0?'opted-out':'permission-not-recorded';
  if(!communicationAllowed(db,c.id,'email','marketing',email))return 'address-suppressed';
  return null;
}
function preview(db,a,rows=contacts(db)){
  const lists=new Map(readLists(db).map(l=>[l.id,l]));
  const included=new Set(a.contactIds),excluded=new Set(a.excludeIds),counts=new Map();
  const includeLists=a.listIds.map(id=>lists.get(id)),excludeLists=a.excludeListIds.map(id=>lists.get(id));
  if([...includeLists,...excludeLists].some(l=>!l))fail('Smart List unavailable');
  for(const c of rows){
    const address=lower(c.email);
    counts.set(address,1+(counts.get(address)||0));
    if(includeLists.some(l=>matches(db,c,l)))included.add(c.id);
    if(excludeLists.some(l=>matches(db,c,l)))excluded.add(c.id);
  }
  const result={eligible:[],excluded:[]};
  for(const c of rows)if(included.has(c.id)){
    const reason=decision(db,c,counts.get(lower(c.email)),excluded.has(c.id));
    if(reason)result.excluded.push({contactId:c.id,reason});
    else result.eligible.push({contactId:c.id});
  }
  return result;
}

const base=`SELECT d.id,d.title,d.subject,d.body,d.created_at AS createdAt,
  COALESCE(m.kind,'email') AS kind,COALESCE(m.revision,0) AS revision,
  COALESCE(m.status,'draft') AS status,m.steps,m.audience,m.execute_at AS executeAt,
  m.started_at AS startedAt,m.recipient_count AS recipients
  FROM campaign_drafts d LEFT JOIN marketing_campaigns m ON m.id=d.id`;
function hydrate(db,{steps,audience,...row}){
  const selected=audience?JSON.parse(audience):{
    contactIds:db.prepare('SELECT contact_id FROM campaign_candidates WHERE campaign_id=?').all(row.id).map(x=>x.contact_id),
    listIds:[],excludeIds:[],excludeListIds:[]
  };
  return {...row,...selected,steps:steps?JSON.parse(steps):[]};
}
function get(db,id){
  const row=db.prepare(base+' WHERE d.id=?').get(id);
  if(!row)fail('Campaign not found');
  return hydrate(db,row);
}
function workflows(db){
  return db.prepare(`WITH jobs AS (
    SELECT workflow_id,contact_id,id AS job_key,state FROM crm_automation_jobs
      WHERE template_id IS NOT NULL AND trigger<>'marketing.step'
    UNION ALL
    SELECT COALESCE(automation_id,'legacy:'||type),contact_id,key,state FROM billing_notice_jobs WHERE mode='live'
  ), accepted AS (
    SELECT job_key,min(created_at) AS at FROM native_automation_audit WHERE state='sent' GROUP BY job_key
  )
  SELECT d.id,d.name AS title,'workflow' AS kind,d.status,d.revision,d.created_at AS createdAt,
    max(a.at) AS executeAt,d.trigger,d.template_id AS templateId,
    count(DISTINCT j.contact_id) AS recipients,count(a.at) AS sent
  FROM automation_definitions d LEFT JOIN jobs j ON j.workflow_id=d.id
    LEFT JOIN accepted a ON j.state='sent' AND j.job_key=a.job_key
  WHERE COALESCE(d.crm_action,d.action)='send_email' AND d.trigger NOT IN ('marketing.step','workflow.graph') GROUP BY d.id`).all();
}
export function smartLists(db,people=contacts(db)){
  return readLists(db)
    .map(l=>({...l,count:people.filter(c=>matches(db,c,l)).length}));
}
export function campaigns(db){
  const people=contacts(db);
  const lists=smartLists(db,people);
  const rows=db.prepare(base+' ORDER BY d.created_at DESC').all().map(row=>{
    const c=hydrate(db,row);
    const sent=db.prepare('SELECT count(*) AS n FROM marketing_sends WHERE campaign_id=?').get(c.id).n;
    const recipients=c.recipients??preview(db,c,people).eligible.length;
    const steps=c.steps.map(step=>{
      const {name,subject,body}=templateVersion(db,step.templateId,step.version);
      return {...step,pinned:{name,subject,body}};
    });
    return {...c,steps,recipients,sent};
  });
  return {campaigns:[...rows,...workflows(db)],lists,contacts:people.filter(c=>!c.archivedAt).map(({id,name,email})=>({id,name,email})),
    templates:db.prepare(`SELECT t.id,t.name,t.folder_id,f.name AS folderName FROM marketing_templates t
      LEFT JOIN marketing_folders f ON f.id=t.folder_id WHERE t.archived=0 AND t.kind='marketing' ORDER BY t.name`).all()};
}

function checkSteps(db,kind,steps){
  if(!Array.isArray(steps)||steps.length>(kind==='email'?1:20))fail('Invalid step count');
  return steps.map((step,i)=>{
    const templateId=text(step.templateId,160),delayMinutes=step.delayMinutes??0;
    if(!Number.isInteger(delayMinutes)||(i===0?delayMinutes!==0:delayMinutes<1||delayMinutes>129600))fail('Invalid step delay');
    const t=templateVersion(db,templateId);
    if(t.kind!=='marketing'||db.prepare('SELECT archived FROM marketing_templates WHERE id=?').get(t.id).archived)
      fail('Select an active marketing template');
    if(/{{\s*(?:amount|reference|due|paid|cycle|payment_link|portal_link)\s*}}/.test(t.subject+t.body))
      fail('Billing variables cannot be used in campaigns');
    return {templateId,delayMinutes,version:t.version};
  });
}
function write(db,input,prior,at){
  const kind=input.kind??'email';
  if(!['email','sequence'].includes(kind)||prior&&prior.status!=='draft')fail('Only drafts can be edited');
  const id=prior?.id||randomUUID(), title=text(input.title,200);
  const audience=selection(db,input),steps=checkSteps(db,kind,input.steps??[]);
  const first=steps.length?templateVersion(db,steps[0].templateId):null;
  const subject=first?.subject??optional(input.subject??prior?.subject,200);
  const body=first?.body??optional(input.body??prior?.body,20000);
  if(prior){
    db.prepare('UPDATE campaign_drafts SET title=?,subject=?,body=? WHERE id=?').run(title,subject,body,id);
    db.prepare('DELETE FROM campaign_candidates WHERE campaign_id=?').run(id);
  }else db.prepare('INSERT INTO campaign_drafts(id,title,subject,body,created_at) VALUES(?,?,?,?,?)').run(id,title,subject,body,at);
  const add=db.prepare('INSERT INTO campaign_candidates(campaign_id,contact_id) VALUES(?,?)');
  for(const cid of audience.contactIds)add.run(id,cid);
  db.prepare(`INSERT INTO marketing_campaigns(id,kind,status,revision,audience,steps) VALUES(?,?,'draft',1,?,?)
    ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,revision=revision+1,audience=excluded.audience,steps=excluded.steps`)
    .run(id,kind,JSON.stringify(audience),JSON.stringify(steps));
  return {id};
}

function transition(db,c,input,at){
  const {action}=input;
  let status;
  let executeAt=c.executeAt;
  const forCampaign=`WHERE event_id IN (SELECT event_id FROM marketing_dispatch WHERE campaign_id=?)`;
  if(action==='schedule'&&c.status==='draft'){
    if(c.steps.length<(c.kind==='sequence'?2:1))fail('Save a marketing template for each step before scheduling');
    if(!Number.isSafeInteger(input.executeAt)||input.executeAt<=at||input.executeAt>8640000000000000)fail('Choose a future execution time');
    const fresh=checkSteps(db,c.kind,c.steps);
    if(fresh.some((t,i)=>t.version!==c.steps[i].version))fail('Template changed. Review and save the draft again');
    if(!preview(db,c).eligible.length)fail('Choose at least one eligible recipient');
    executeAt=input.executeAt;
    status='scheduled';
  }else if(action==='pause'&&['scheduled','running'].includes(c.status)){
    // In-flight reservations cannot be recalled. Do not race a provider handoff.
    if(db.prepare("SELECT 1 FROM crm_automation_jobs "+forCampaign+" AND state='sending'").get(c.id))
      fail('Wait for in-flight delivery to settle before pausing');
    db.prepare(`UPDATE crm_automation_jobs SET state='held',approved_at=NULL,next_at=?,reason='Campaign paused'
      ${forCampaign} AND state IN ('held','pending')`).run(PARKED,c.id);
    status='paused';
  }else if(action==='resume'&&c.status==='paused'){
    db.prepare(`UPDATE crm_automation_jobs SET next_at=max(due_at,?),reason='Awaiting owner approval'
      ${forCampaign} AND state='held'`).run(at,c.id);
    status=c.startedAt?'running':'scheduled';
  }else if(action==='cancel'&&['scheduled','paused','running'].includes(c.status)){
    db.prepare(`UPDATE crm_automation_jobs SET state='cancelled',approved_at=NULL,reason='Campaign cancelled'
      ${forCampaign} AND state IN ('held','pending')`).run(c.id);
    status='cancelled';
  }else fail('Invalid campaign transition');
  db.prepare('UPDATE marketing_campaigns SET status=?,execute_at=?,revision=revision+1 WHERE id=?').run(status,executeAt,c.id);
  audit(db,{key:c.id,type:'marketing.step'},status,'Campaign '+status,at);
  return {id:c.id,status};
}

export function campaignAction(db,input,at=Date.now()){
  return atomic(db,()=>{
    if(input.action==='listPreview'){
      const tree=validateRules(input.tree),rows=contacts(db),counts=new Map();
      for(const c of rows)counts.set(lower(c.email),(counts.get(lower(c.email))||0)+1);
      const members=rows.filter(c=>matches(db,c,{tree})).map(c=>({
        id:c.id,name:c.name,reason:decision(db,c,counts.get(lower(c.email)),false)
      }));
      const offset=Number.isSafeInteger(input.offset)&&input.offset>=0?input.offset:0;
      return {total:members.length,eligible:members.filter(c=>!c.reason).length,offset,rows:members.slice(offset,offset+20)};
    }
    if(['listSave','listDelete'].includes(input.action)){
      const prior=input.id?readLists(db).find(l=>l.id===input.id):null;
      if(input.id&&(!prior||input.revision!==prior.revision))fail('List changed. Reload before editing');
      if(prior){
        for(const c of db.prepare('SELECT audience,status FROM marketing_campaigns').all()){
          const a=JSON.parse(c.audience);
          if([...(a.listIds||[]),...(a.excludeListIds||[])].includes(prior.id)&&
             (input.action==='listDelete'||['scheduled','running','paused'].includes(c.status)))
             fail('List used by a campaign. Duplicate it or remove the reference first.');
        }
      }
      if(input.action==='listDelete'){
        if(!prior)fail('Select a saved list');
        db.prepare('DELETE FROM marketing_list_rules WHERE list_id=?').run(prior.id);
        db.prepare('DELETE FROM marketing_lists WHERE id=?').run(prior.id);
        return {deleted:true};
      }
      const id=prior?.id||randomUUID(),name=text(input.name,100),tree=validateRules(input.tree);
      if(db.prepare('SELECT 1 FROM marketing_lists WHERE name=? COLLATE NOCASE AND id<>?').get(name,id))fail('List name already in use');
      // An invalid legacy stage prevents an older matcher from including everyone on rollback.
      db.prepare("INSERT INTO marketing_lists VALUES(?,?,'','advanced','') ON CONFLICT(id) DO UPDATE SET name=excluded.name,tag='',stage='advanced',search=''").run(id,name);
      db.prepare('INSERT INTO marketing_list_rules VALUES(?,?,1) ON CONFLICT(list_id) DO UPDATE SET definition=excluded.definition,revision=revision+1').run(id,JSON.stringify(tree));
      return {id,revision:(prior?.revision||0)+1};
    }
    if(input.action==='list'){
      const name=text(input.name,100),tag=optional(input.tag,100),stage=optional(input.stage,20),search=optional(input.search,100);
      if(stage&&!STAGES.includes(stage))fail('Invalid stage');
      if(!tag&&!search&&!stage)fail('At least one list rule is required');
      const id=randomUUID();
      const r=db.prepare('INSERT OR IGNORE INTO marketing_lists VALUES(?,?,?,?,?)').run(id,name,tag,stage,search);
      if(!r.changes)fail('List name already in use');
      return {id};
    }
    if(input.action==='preview')return preview(db,selection(db,input));
    const c=input.id?get(db,input.id):null;
    if(c&&c.revision!==input.revision)fail('Campaign changed. Reload before editing');
    if(input.action==='save')return write(db,input,c,at);
    if(!c)fail('Campaign required');
    if(input.action==='duplicate')return write(db,{...c,title:c.title.slice(0,193)+' (copy)'},null,at);
    return transition(db,c,input,at);
  });
}

function queue(db,c,contactId,recipientHash,step,dueAt,at){
  const id=randomUUID();
  enqueue(db,{eventId:id,eventType:'marketing.step',schemaVersion:1,createdAt:at,recordId:id,
    sourceModule:'marketing',correlationId:hash(c.id),data:{}});
  db.prepare('INSERT INTO marketing_dispatch VALUES(?,?,?,?,?,?)').run(id,c.id,contactId,recipientHash,step,dueAt);
}

function start(db,c,at){
  // Resolve lists at execution, not draft creation. Later additions do not join
  // a running sequence; each remaining step still rechecks current eligibility.
  const rows=contacts(db),people=new Map(rows.map(r=>[r.id,r]));
  const {eligible}=preview(db,c,rows);
  for(const {contactId} of eligible)queue(db,c,contactId,hash(people.get(contactId).email),1,c.executeAt,at);
  db.prepare(`UPDATE marketing_campaigns SET status=?,revision=revision+1,started_at=?,recipient_count=? WHERE id=?`)
    .run(eligible.length?'running':'completed',at,eligible.length,c.id);
}
function advance(db,c,at){
  const rows=db.prepare(`SELECT x.*,j.state,j.next_at,e.status AS event_status
    FROM marketing_dispatch x JOIN native_outbox e ON e.id=x.event_id
    LEFT JOIN crm_automation_jobs j ON j.event_id=x.event_id AND j.trigger='marketing.step'
    WHERE x.campaign_id=? AND NOT EXISTS (
      SELECT 1 FROM marketing_dispatch y WHERE y.campaign_id=x.campaign_id
      AND y.contact_id=x.contact_id AND y.step>x.step)`).all(c.id);
  let active=false,failed=false;
  for(const r of rows){
    if(r.event_status==='failed'||r.state==='failed'){failed=true;continue}
    if(r.state==='sent'){
      if(r.step<c.steps.length){
        const due=r.next_at+c.steps[r.step].delayMinutes*MIN;
        if(at>=due)queue(db,c,r.contact_id,r.recipient_hash,r.step+1,due,at);
        active=true;
      }
    }else if(r.state!=='cancelled'&&!(r.event_status==='completed'&&!r.state))active=true;
  }
  if(!active)db.prepare('UPDATE marketing_campaigns SET status=?,revision=revision+1 WHERE id=?')
    .run(failed?'failed':'completed',c.id);
}
export function runCampaigns(db,at=Date.now()){
  const due=db.prepare(`SELECT id FROM marketing_campaigns WHERE status='running'
    OR (status='scheduled' AND execute_at<=?) ORDER BY execute_at`).all(at);
  for(const {id} of due)atomic(db,()=>{
    const c=get(db,id);
    if(c.status==='scheduled'&&c.executeAt<=at)start(db,c,at);
    else if(c.status==='running')advance(db,c,at);
  });
}

function eligible(db,c,x){
  if(!c||!['running','paused'].includes(c.status))return null;
  const person=db.prepare(`SELECT c.*,p.permitted,
    (SELECT group_concat(DISTINCT stage) FROM opportunities WHERE contact_id=c.id) AS stages
    FROM contacts c LEFT JOIN marketing_permissions p ON p.contact_id=c.id WHERE c.id=?`).get(x.contact_id);
  if(!person||hash(person.email)!==x.recipient_hash)return null;
  const count=db.prepare('SELECT count(*) n FROM contacts WHERE lower(trim(email))=?').get(lower(person.email)).n;
  if(decision(db,person,count,c.excludeIds.includes(person.id)))return null;
  const lists=new Map(readLists(db).map(l=>[l.id,l]));
  if(c.excludeListIds.some(id=>!lists.has(id)||matches(db,person,lists.get(id))))return null;
  if(!c.contactIds.includes(person.id)&&!c.listIds.some(id=>lists.has(id)&&matches(db,person,lists.get(id))))return null;
  return person;
}
export function campaignEligible(db,j){
  const x=db.prepare('SELECT * FROM marketing_dispatch WHERE event_id=?').get(j.event_id);
  if(!x||x.contact_id!==j.contact_id||x.recipient_hash!==j.recipient_hash)return null;
  const c=get(db,x.campaign_id);
  if(c.status!=='running')return null;
  return eligible(db,c,x);
}

// Synchronous native outbox handler. A pinned, held job reuses approval,
// SMTP reservation, opt-out rechecks and retry policy from CRM automation.
export function handleCampaignStep(db,event,_key,at){
  const x=db.prepare('SELECT * FROM marketing_dispatch WHERE event_id=?').get(event.eventId);
  if(!x||x.event_id!==event.recordId)fail('Campaign step unavailable');
  const c=get(db,x.campaign_id),step=c.steps[x.step-1],person=eligible(db,c,x);
  if(!person){
    audit(db,{key:x.event_id,type:event.eventType},'cancelled','Campaign or recipient no longer eligible',at);
    return;
  }
  const template=templateVersion(db,step.templateId,step.version);
  if(template.kind!=='marketing')fail('Invalid campaign template');
  const rendered=renderTemplate(template,{name:person.name,email:person.email,phone:person.phone});
  // Keep the foreign-key relationship without activating an additional workflow.
  db.prepare(`INSERT OR IGNORE INTO automation_definitions(id,name,trigger,status,action,condition_kind,min_amount,created_at,updated_at)
    VALUES('marketing.step','Marketing delivery','marketing.step','archived','send_email','any',0,?,?)`).run(at,at);
  const id=randomUUID();
  db.prepare(`INSERT INTO crm_automation_jobs(id,workflow_id,workflow_version,event_id,trigger,business_key,
    contact_id,template_id,template_version,category,recipient_hash,subject,body,due_at,next_at,state,reason)
    VALUES(?,'marketing.step',?,?,'marketing.step',?,?,?,?, 'marketing',?,?,?,?,?,'held','Awaiting owner approval')`)
    .run(id,c.revision,x.event_id,x.event_id,x.contact_id,template.id,template.version,x.recipient_hash,
      rendered.subject,rendered.body,x.due_at,c.status==='paused'?PARKED:x.due_at);
  audit(db,{key:id,type:event.eventType},'held','Campaign email awaiting owner approval',at);
}
