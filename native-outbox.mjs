import { randomUUID } from 'node:crypto';
import { atomic } from './store.mjs';
import { authenticatedEvent, noticeTypes, validateEvent } from './native-events.mjs';
import { audit } from './marketing-automation.mjs';

const clockSql = 'CAST(unixepoch(\'subsec\')*1000 AS INTEGER)';
const uid = 'lower(hex(randomblob(16)))';
const quote = s => "'" + s + "'"; // Static schema constants only.

// SQLite triggers also cover imports and synchronous writes outside the HTTP server.
function capture(name, operation, when, type, source, record='NEW.id', options={}) {
  const {id=uid, data="'{}'", job='NULL', after='', at=clockSql} = options;
  return `CREATE TRIGGER IF NOT EXISTS native_emit_${name} AFTER ${operation}
    WHEN ${when} BEGIN
      INSERT INTO native_outbox(id,type,source,record_id,created_at,correlation_id,data,job_key)
      VALUES(${id},${type},'${source}',${record},${at},${uid},${data},${job});
      ${after}
    END;`;
}

export function migrateOutbox(db) {
  // Use the mapped CRM record where available. Unmapped notices retain a local
  // reference only. Dispatch always uses the existing unique job key.
  const noticeRecord = `COALESCE(
    (SELECT id FROM stripe_billing_records WHERE mode=NEW.mode AND account_id=NEW.account_id
      AND (provider_id=NEW.provider_id OR subscription_id=NEW.provider_id) LIMIT 1),
    'notice_'||NEW.rowid)`;
  const cases = Object.entries(noticeTypes).map(([k,v])=>'WHEN '+quote(k)+' THEN '+quote(v)).join(' ');
  atomic(db,()=>db.exec(`
    CREATE TABLE IF NOT EXISTS native_outbox(
      id TEXT PRIMARY KEY, type TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL, record_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      correlation_id TEXT NOT NULL, data TEXT NOT NULL, job_key TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','failed')),
      attempts INTEGER NOT NULL DEFAULT 0, replays INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0, token TEXT, lease_until INTEGER,
      started_at INTEGER, finished_at INTEGER, reason TEXT,
      CHECK(length(record_id) BETWEEN 1 AND 160 AND record_id NOT GLOB '*[^a-zA-Z0-9_-]*'
        AND lower(substr(record_id,1,3)) NOT IN ('sk_','rk_','eyj')
        AND lower(record_id) NOT GLOB 'whsec_*' AND lower(record_id) NOT GLOB 'ghp_*'
        AND lower(record_id) NOT GLOB 'github_pat_*' AND lower(substr(record_id,1,4)) NOT IN ('akia','asia'))
    );
    CREATE INDEX IF NOT EXISTS native_subscription_lookup ON stripe_billing_records(mode,account_id,subscription_id);
    CREATE INDEX IF NOT EXISTS native_ready ON native_outbox(status,next_at);
    CREATE INDEX IF NOT EXISTS native_leases ON native_outbox(status,lease_until);
    CREATE TABLE IF NOT EXISTS native_event_history(
      seq INTEGER PRIMARY KEY, event_id TEXT NOT NULL REFERENCES native_outbox(id),
      status TEXT NOT NULL, attempt INTEGER NOT NULL, replay INTEGER NOT NULL,
      at INTEGER NOT NULL, reason TEXT);
    CREATE INDEX IF NOT EXISTS native_history_id ON native_event_history(event_id,seq);
    CREATE TABLE IF NOT EXISTS native_receipts(
      event_id TEXT PRIMARY KEY REFERENCES native_outbox(id), processed_at INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS native_received AFTER INSERT ON native_outbox BEGIN
      INSERT INTO native_event_history(event_id,status,attempt,replay,at)
      VALUES(NEW.id,'pending',0,0,${clockSql});
    END;
    ${capture('contact','INSERT ON contacts','1',"'contact.created'",'contacts')}
    ${capture('contact_change','UPDATE ON contacts',
      'OLD.name IS NOT NEW.name OR OLD.email IS NOT NEW.email OR OLD.phone IS NOT NEW.phone OR OLD.tags IS NOT NEW.tags',
      "'contact.updated'",'contacts')}
    ${capture('appointment','UPDATE OF state ON bookings',
      "NEW.state<>OLD.state AND NEW.state IN ('confirmed','released')","'appointment.'||NEW.state",'bookings')}
    ${capture('rescheduled','UPDATE OF starts,ends ON bookings',
      "NEW.state='confirmed' AND OLD.state='confirmed' AND (OLD.starts<>NEW.starts OR OLD.ends<>NEW.ends)","'appointment.rescheduled'",'bookings')}
    ${capture('growth','INSERT ON growth_outbox','1','NEW.event_type','pipeline','NEW.aggregate_id',{
      id:'NEW.id',at:'NEW.created_at',data:"json_object('stage',json_extract(NEW.payload,'$.stage'),'version',NEW.aggregate_version)"})}
    ${capture('billing','INSERT ON stripe_billing_records','1',"NEW.kind||'.created'",'billing')}
    ${capture('invoice','UPDATE OF status ON stripe_billing_records',
      "NEW.kind='invoice' AND OLD.status<>NEW.status AND NEW.status IN ('open','paid','void','uncollectible')",
      "CASE NEW.status WHEN 'open' THEN 'invoice.opened' WHEN 'paid' THEN 'payment.succeeded' ELSE 'invoice.closed' END",'billing')}
    ${capture('subscription','UPDATE OF status ON stripe_billing_records',
      "NEW.kind='subscription' AND OLD.status<>NEW.status AND NEW.status IN ('active','canceled')",
      "CASE NEW.status WHEN 'active' THEN 'subscription.activated' ELSE 'subscription.cancelled' END",'billing')}
    ${capture('notice','INSERT ON billing_notice_jobs',"NEW.state='pending'",
      'CASE NEW.type '+cases+' END','billing',noticeRecord,{
        job:'NEW.key',after:`SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM native_outbox WHERE job_key=NEW.key)
          THEN RAISE(ABORT,'Unknown billing trigger') END;
          UPDATE billing_notice_jobs SET state='awaiting_event' WHERE key=NEW.key;`})}
  `));
}

function envelope(r) {
  return validateEvent({eventId:r.id,eventType:r.type,schemaVersion:r.version,sourceModule:r.source,
    createdAt:r.created_at,recordId:r.record_id,correlationId:r.correlation_id,data:JSON.parse(r.data)});
}
export function enqueue(db,event) {
  const e=validateEvent(event);
  const result=db.prepare(`INSERT INTO native_outbox(id,type,version,source,created_at,record_id,correlation_id,data)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).run(e.eventId,e.eventType,e.schemaVersion,e.sourceModule,
      e.createdAt,e.recordId,e.correlationId,JSON.stringify(e.data));
  if (!result.changes) {
    const old=envelope(db.prepare('SELECT * FROM native_outbox WHERE id=?').get(e.eventId));
    if (Object.keys(old).some(k=>k!=='data' && old[k]!==e[k]) ||
        old.data.stage!==e.data.stage || old.data.version!==e.data.version) throw Error('Event ID conflict');
  }
  return {eventId:e.eventId,duplicate:!result.changes};
}
export function receiveWebhook(db,...args) {
  const e=authenticatedEvent(...args);
  const table={contacts:'contacts',bookings:'bookings',pipeline:'opportunities'}[e.sourceModule];
  return atomic(db,()=>{
    if (!db.prepare('SELECT 1 FROM '+table+' WHERE id=?').get(e.recordId)) throw Error('Unknown record');
    if (e.sourceModule==='pipeline' && !db.prepare(
      'SELECT 1 FROM opportunity_history WHERE opportunity_id=? AND version=? AND to_stage=?'
    ).get(e.recordId,e.data.version,e.data.stage)) throw Error('Unknown transition');
    return enqueue(db,e);
  });
}

function log(db,id,at) {
  db.prepare(`INSERT INTO native_event_history(event_id,status,attempt,replay,at,reason)
    SELECT id,status,attempts,replays,?,reason FROM native_outbox WHERE id=?`).run(at,id);
}

// Only synchronous transactional handlers. External effects belong to existing durable queues.
export function dispatch(db,event,jobKey,at) {
  if (jobKey) {
    const job=db.prepare('SELECT key,type,state FROM billing_notice_jobs WHERE key=?').get(jobKey);
    if (!job || noticeTypes[job.type]!==event.eventType) throw Error('Notice unavailable');
    // Cancellation can win while awaiting dispatch. Never reset another delivery state.
    const released=db.prepare("UPDATE billing_notice_jobs SET state='pending' WHERE key=? AND state='awaiting_event'").run(jobKey);
    audit(db,job,released.changes?'pending':'skipped',released.changes?'Native event accepted':'Notice no longer held',at);
  } else {
    audit(db,{key:event.eventId,type:event.eventType},'received','No additional delivery action configured',at);
  }
}

export function worker(db,{maxAttempts=5,baseMs=1000,leaseMs=30000,now=Date.now,handle=dispatch,handlers=new Map()}={}) {
  if (![maxAttempts,baseMs,leaseMs].every(n=>Number.isSafeInteger(n)&&n>0)
      || maxAttempts>25 || baseMs>3600000 || leaseMs>3600000) throw Error('Invalid retry settings');

  function fail(row,at,reason,permanent=false) {
    const dead=permanent || row.attempts>=maxAttempts;
    const next=dead?0:at+Math.min(3600000,baseMs*2**(row.attempts-1));
    const result=db.prepare(`UPDATE native_outbox SET status=?,reason=?,next_at=?,finished_at=?,
      token=NULL,lease_until=NULL WHERE id=? AND status='processing' AND token=?`)
      .run(dead?'failed':'pending',reason,next,dead?at:null,row.id,row.token);
    if (result.changes) log(db,row.id,at);
  }

  function claim() {
    return atomic(db,()=>{
      const at=now();
      for (const row of db.prepare("SELECT * FROM native_outbox WHERE status='processing' AND lease_until<=? ORDER BY lease_until LIMIT 25").all(at))
        fail(row,at,'lease_expired');
      const row=db.prepare(`UPDATE native_outbox SET status='processing',attempts=attempts+1,
        token=?,lease_until=?,started_at=?,reason=NULL WHERE id=(
        SELECT id FROM native_outbox WHERE status='pending' AND next_at<=? ORDER BY next_at,rowid LIMIT 1)
        RETURNING id,token`).get(randomUUID(),at+leaseMs,at,at);
      if (row) log(db,row.id,at);
      return row;
    });
  }

  function processClaim({id,token}) {
    return atomic(db,()=>{
      const at=now();
      const row=db.prepare("SELECT * FROM native_outbox WHERE id=? AND status='processing' AND token=? AND lease_until>?").get(id,token,at);
      if (!row) return false;
      let event;
      try { event=envelope(row); } catch { fail(row,at,'invalid_schema',true); return false; }
      db.exec('SAVEPOINT native_action');
      try {
        if (db.prepare('INSERT OR IGNORE INTO native_receipts VALUES(?,?)').run(id,at).changes) {
          // SCRUM-25 can register ordinary domain handlers without overriding billing.
          const action=row.job_key ? handle : handlers.get(event.eventType) ?? handle;
          if (action.constructor.name==='AsyncFunction') throw Error('Async handler not allowed');
          const result=action(db,event,row.job_key,at);
          if (result?.then) throw Error('Async handler not allowed');
        }
        db.exec('RELEASE native_action');
      } catch {
        db.exec('ROLLBACK TO native_action; RELEASE native_action');
        fail(row,now(),'handler_failed');
        return false;
      }
      const end=now();
      db.prepare(`UPDATE native_outbox SET status='completed',token=NULL,lease_until=NULL,
        next_at=0,finished_at=? WHERE id=?`).run(end,id);
      log(db,id,end);
      return true;
    });
  }
  function drain(limit=25) {
    for (let i=0;i<limit;i++) {
      const item=claim();
      if (!item) break;
      processClaim(item);
    }
  }
  return {claim,processClaim,drain};
}

export function replay(db,{eventId,expectedReplay,confirmation},at=Date.now()) {
  if (confirmation!=='REPLAY' || typeof eventId!=='string' || !Number.isSafeInteger(expectedReplay))
    throw Error('Confirm the failed event and revision');
  return atomic(db,()=>{
    const row=db.prepare("SELECT * FROM native_outbox WHERE id=? AND status='failed' AND replays=?").get(eventId,expectedReplay);
    if (!row || db.prepare('SELECT 1 FROM native_receipts WHERE event_id=?').get(eventId))
      throw Error('Event is not eligible for replay');
    envelope(row);
    if (row.job_key && !db.prepare("SELECT 1 FROM billing_notice_jobs WHERE key=? AND state IN ('awaiting_event','skipped')").get(row.job_key))
      throw Error('Delivery already reserved or unavailable');
    db.prepare(`UPDATE native_outbox SET status='pending',attempts=0,replays=replays+1,
      reason='owner_replay',next_at=?,started_at=NULL,finished_at=NULL WHERE id=?`).run(at,eventId);
    log(db,eventId,at);
    return {eventId,status:'pending'};
  });
}

export function eventHistory(db,eventId=null) {
  return db.prepare(`SELECT h.seq,h.event_id,h.status,h.attempt,h.replay,h.at,h.reason,
    e.type,e.correlation_id,e.created_at,e.next_at,e.started_at,e.finished_at,e.status AS current_status
    FROM native_event_history h JOIN native_outbox e ON h.event_id=e.id
    WHERE (? IS NULL OR h.event_id=?) ORDER BY h.seq DESC LIMIT 300`).all(eventId,eventId);
}
export function deadLetters(db,after=0) {
  return db.prepare(`SELECT rowid AS cursor,id,type,correlation_id,attempts,replays,finished_at,reason
    FROM native_outbox WHERE status='failed' AND rowid>? ORDER BY rowid LIMIT 100`).all(after);
}
