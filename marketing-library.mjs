import {randomUUID} from 'node:crypto';
import {atomic} from './store.mjs';

export function migrateLibrary(db){
  db.exec(`CREATE TABLE IF NOT EXISTS marketing_folders (
    id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE,
    parent_id TEXT REFERENCES marketing_folders(id),archived INTEGER NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX IF NOT EXISTS marketing_folder_name
      ON marketing_folders(COALESCE(parent_id,''),name) WHERE archived=0;`);
  const columns=db.prepare('PRAGMA table_info(marketing_templates)').all().map(x=>x.name);
  if(!columns.includes('folder_id'))db.exec('ALTER TABLE marketing_templates ADD COLUMN folder_id TEXT REFERENCES marketing_folders(id)');
  if(!columns.includes('archived'))db.exec('ALTER TABLE marketing_templates ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
  db.exec(`CREATE TRIGGER IF NOT EXISTS keep_workflow_template BEFORE DELETE ON marketing_templates
    WHEN EXISTS (SELECT 1 FROM automation_definitions WHERE template_id=OLD.id AND status='active')
    BEGIN SELECT RAISE(ABORT,'Template assigned to active automation'); END;`);
}

export function folders(db){
  return db.prepare('SELECT id,name,parent_id FROM marketing_folders WHERE archived=0 ORDER BY name').all();
}
export function checkFolder(db,id){
  if(id==null||id==='')return null;
  if(typeof id!=='string'||!db.prepare('SELECT 1 FROM marketing_folders WHERE id=? AND archived=0').get(id))
    throw Error('Choose an existing folder');
  return id;
}
export function organise(db,{operation,id,name,parentId,expectedVersion}){
  return atomic(db,()=>{
    if(['archiveTemplate','moveTemplate','restoreTemplate'].includes(operation)){
      const t=db.prepare('SELECT * FROM marketing_templates WHERE id=?').get(id);
      if(!t||t.current_version!==expectedVersion)throw Error('Refresh the template before changing it');
      if(operation==='moveTemplate'){
        db.prepare('UPDATE marketing_templates SET folder_id=? WHERE id=?').run(checkFolder(db,parentId),id);
      }else{
        if(operation==='archiveTemplate'&&db.prepare("SELECT 1 FROM automation_definitions WHERE template_id=? AND status<>'archived'").get(id))
          throw Error('Reassign this template in Automation before archiving it');
        db.prepare('UPDATE marketing_templates SET archived=? WHERE id=?').run(Number(operation==='archiveTemplate'),id);
      }
      return {id};
    }
    const creating=operation==='createFolder';
    const folder=creating?{id:randomUUID()}:db.prepare('SELECT * FROM marketing_folders WHERE id=? AND archived=0').get(id);
    if(!folder)throw Error('Folder unavailable');
    if(operation==='archiveFolder'){
      if(db.prepare('SELECT 1 FROM marketing_folders WHERE parent_id=? AND archived=0').get(id))
        throw Error('Move the subfolders first');
      db.prepare('UPDATE marketing_templates SET folder_id=NULL WHERE folder_id=?').run(id);
      db.prepare('UPDATE marketing_folders SET archived=1 WHERE id=?').run(id);
      return {id};
    }
    if(!creating&&!['renameFolder','moveFolder','editFolder'].includes(operation))throw Error('Unknown library action');
    const label=operation==='moveFolder'?folder.name:typeof name==='string'?name.trim():'';
    if(!label||label.length>80||/[\x00-\x1f]/.test(label))throw Error('Enter a folder name of up to 80 characters');
    const parent=operation==='renameFolder'?folder.parent_id:checkFolder(db,parentId);
    for(let p=parent;p;p=db.prepare('SELECT parent_id FROM marketing_folders WHERE id=?').get(p).parent_id)
      if(p===folder.id)throw Error('Cannot move a folder inside itself');
    if(db.prepare('SELECT 1 FROM marketing_folders WHERE parent_id IS ? AND name=? AND archived=0 AND id<>?').get(parent,label,folder.id))
      throw Error('That folder name is already in use');
    if(creating)db.prepare('INSERT INTO marketing_folders(id,name,parent_id) VALUES(?,?,?)').run(folder.id,label,parent);
    else db.prepare('UPDATE marketing_folders SET name=?,parent_id=? WHERE id=?').run(label,parent,id);
    return {id:folder.id};
  });
}
