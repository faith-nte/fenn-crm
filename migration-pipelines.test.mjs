import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { stagePipelines } from './migration-pipelines.mjs';

test('preserve distinct source stages, values and history without creating sales or overwriting snapshots', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE contacts(id TEXT PRIMARY KEY,source_id TEXT UNIQUE);
    INSERT INTO contacts VALUES ('local','external');
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO settings VALUES ('highLevelLocation','"test"');`);
  const pipelines = [10,5,2,7,5,4].map((n,i)=>({id:'p'+i,name:'Pipeline '+i,
    stages:Array.from({length:n},(_,j)=>({id:'s'+j,name:'Stage '+j}))}));
  const opportunity = {id:'o',locationId:'test',contactId:'external',pipelineId:'p0',
    pipelineStageId:'s7',status:'open',assignedTo:'owner',monetaryValue:12.34,history:[{at:123}]};
  const run = (...opportunities) => stagePipelines(db,{locationId:'test',pipelines,opportunities});
  assert.throws(()=>run({...opportunity,pipelineId:'p2'}));
  assert.throws(()=>run({...opportunity,contactId:'missing'}));
  assert.throws(()=>run(opportunity,opportunity));
  assert.deepEqual(run(opportunity),{pipelines:6,stages:33,opportunities:1,added:40});
  assert.equal(run(opportunity).added,0);
  assert.throws(()=>run({...opportunity,status:'won'}));
  assert.deepEqual(JSON.parse(db.prepare('SELECT snapshot FROM ghl_opportunity_archive').get().snapshot),opportunity);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  db.close();
});
