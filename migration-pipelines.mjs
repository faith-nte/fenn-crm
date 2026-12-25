import { atomic, setting } from './store.mjs';

const valid = (ok, reason) => { if (!ok) throw Error(reason); };
const id = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const label = s => typeof s === 'string' && s.trim().length > 0;

// Private staging tables only. Never emit growth events or guess lifecycle mappings.
// Input: scoped, paginated export consolidated into pipelines and opportunities.
// Keep full original objects (including owner, history and currency) without conversion.
export function stagePipelines(db, {locationId, pipelines, opportunities}) {
  return atomic(db, () => {
    valid(id(locationId) && setting(db,'highLevelLocation') === locationId, 'Location mismatch');
    valid(Array.isArray(pipelines) && pipelines.length && Array.isArray(opportunities), 'Incomplete export');
    db.exec(`
      CREATE TABLE IF NOT EXISTS ghl_pipeline_archive(
        id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ghl_stage_archive(
        pipeline_id TEXT REFERENCES ghl_pipeline_archive(id), id TEXT, snapshot TEXT NOT NULL,
        PRIMARY KEY(pipeline_id,id));
      CREATE TABLE IF NOT EXISTS ghl_opportunity_archive(
        id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id),
        pipeline_id TEXT NOT NULL, stage_id TEXT NOT NULL, snapshot TEXT NOT NULL,
        FOREIGN KEY(pipeline_id,stage_id) REFERENCES ghl_stage_archive(pipeline_id,id));
    `);
    const seen = new Set();
    let added = 0;
    function preserve(table, keys, record) {
      valid(id(record.id), 'Invalid source identity');
      const key = JSON.stringify([table,...Object.values(keys)]);
      valid(!seen.has(key), 'Duplicate source record');
      seen.add(key);
      const names = Object.keys(keys), values = Object.values(keys);
      const previous = db.prepare('SELECT * FROM '+table+' WHERE '+names.map(k=>k+'=?').join(' AND ')).get(...values);
      if (previous) {
        valid(previous.snapshot === record.snapshot &&
          Object.entries(record).every(([k,v]) => previous[k] === v), 'Existing snapshot differs. Review delta.');
        return;
      }
      db.prepare('INSERT INTO '+table+' ('+Object.keys(record).join(',')+') VALUES ('+
        Object.keys(record).map(()=>'?').join(',')+')').run(...Object.values(record));
      added++;
    }
    const stages = new Set();
    for (const p of pipelines) {
      valid(label(p.name) && Array.isArray(p.stages) && p.stages.length, 'Missing stages');
      valid(!p.locationId || p.locationId === locationId, 'Foreign pipeline');
      preserve('ghl_pipeline_archive',{id:p.id},{id:p.id,snapshot:JSON.stringify(p)});
      for (const s of p.stages) {
        valid(label(s.name) && (!s.pipelineId || s.pipelineId === p.id) &&
          (!s.locationId || s.locationId === locationId), 'Invalid stage');
        const keys = {pipeline_id:p.id,id:s.id};
        preserve('ghl_stage_archive',keys,{...keys,snapshot:JSON.stringify(s)});
        stages.add(JSON.stringify([p.id,s.id]));
      }
    }
    const lookup = db.prepare('SELECT id FROM contacts WHERE source_id=?');
    for (const o of opportunities) {
      valid(o.locationId === locationId && id(o.contactId) && label(o.status) &&
        stages.has(JSON.stringify([o.pipelineId,o.pipelineStageId])), 'Invalid opportunity association');
      const contact = lookup.get(o.contactId);
      valid(contact, 'Missing opportunity contact');
      preserve('ghl_opportunity_archive',{id:o.id},{id:o.id,contact_id:contact.id,
        pipeline_id:o.pipelineId,stage_id:o.pipelineStageId,snapshot:JSON.stringify(o)});
    }
    return {pipelines:pipelines.length, stages:stages.size, opportunities:opportunities.length, added};
  });
}
