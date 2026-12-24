import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateMarketingAutomation,saveTemplate,duplicateTemplate,templates,templateHistory,
  templateVersion,renderTemplate} from './marketing-automation.mjs';
import {folders,organise} from './marketing-library.mjs';

const message={kind:'marketing',name:'Invitation',subject:'Hello {{name}}',body:'Welcome {{full_name}}'};
function setup(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  migrateMarketingAutomation(db);
  return db;
}
test('upgrade preserves original five-column templates, workflow assignments and immutable version content',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE marketing_templates(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,current_version INTEGER NOT NULL,created_at INTEGER NOT NULL);
    INSERT INTO marketing_templates VALUES('builtin-invoice_request','Original','transactional',1,123);
    CREATE TABLE marketing_template_versions(template_id TEXT,version INTEGER,subject TEXT,body TEXT,created_at INTEGER,PRIMARY KEY(template_id,version));
    INSERT INTO marketing_template_versions VALUES('builtin-invoice_request',1,'Original subject','Original body',123);`);
  migrateMarketingAutomation(db);
  const before=db.prepare('SELECT * FROM automation_definitions ORDER BY id').all();
  migrateMarketingAutomation(db);
  assert.deepEqual(db.prepare('SELECT * FROM automation_definitions ORDER BY id').all(),before);
  assert.equal(templateVersion(db,'builtin-invoice_request').body,'Original body');
  assert.throws(()=>organise(db,{operation:'archiveTemplate',id:'builtin-invoice_request',expectedVersion:1}),/Reassign/);
  assert.throws(()=>db.exec("DELETE FROM marketing_templates WHERE id='builtin-invoice_request'"),/active automation/);
  assert.equal(templates(db).length,10);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});
test('folder management validates cycles, naming conflicts and safe unfiling',t=>{
  const db=setup(t);
  const root=organise(db,{operation:'createFolder',name:'Offers'}).id;
  const child=organise(db,{operation:'createFolder',name:'New',parentId:root}).id;
  assert.throws(()=>organise(db,{operation:'createFolder',name:'OFFERS'}),/already/);
  assert.throws(()=>organise(db,{operation:'moveFolder',id:root,parentId:child}),/itself/);
  assert.throws(()=>organise(db,{operation:'archiveFolder',id:root}),/subfolders/);
  organise(db,{operation:'editFolder',id:child,parentId:null,name:'Updated'});
  const t1=saveTemplate(db,{...message,folderId:root});
  organise(db,{operation:'moveTemplate',id:t1.id,parentId:child,expectedVersion:1});
  assert.equal(templateVersion(db,t1.id).folder_id,child);
  organise(db,{operation:'archiveFolder',id:child});
  assert.equal(folders(db).length,1);
  assert.equal(templateVersion(db,t1.id).folder_id,null);
  assert.throws(()=>saveTemplate(db,{...message,folderId:child}),/existing folder/);
});
test('template copy, archive and restore retain pinned previews and history',t=>{
  const db=setup(t);
  const id=saveTemplate(db,message).id;
  const saved=saveTemplate(db,{...message,id,expectedVersion:1,body:'Updated'});
  const copy=duplicateTemplate(db,id);
  assert.equal(copy.body,saved.body);
  assert.equal(copy.version,1);
  assert.throws(()=>organise(db,{id,operation:'archiveTemplate',expectedVersion:1}),/Refresh/);
  organise(db,{id,operation:'archiveTemplate',expectedVersion:2});
  assert.equal(templates(db,true)[0].id,id);
  assert.ok(!templates(db).some(t=>t.id===id));
  assert.throws(()=>saveTemplate(db,{...message,id,expectedVersion:2}),/Restore/);
  assert.deepEqual(renderTemplate(templateVersion(db,id,1),{name:'Alex Example'}),
    {subject:'Hello Alex',body:'Welcome Alex Example'});
  organise(db,{id,operation:'restoreTemplate',expectedVersion:2});
  assert.equal(templateHistory(db,id).length,2);
  assert.equal(templates(db,true).length,0);
});
