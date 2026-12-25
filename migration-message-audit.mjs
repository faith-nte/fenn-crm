// Compare the consolidated location export with a restored database before and after
// insert-only rehearsal. Return aggregate evidence only. Never fetch attachment URLs.
import { archivedEmailId } from './conversations.mjs';
import { setting } from './store.mjs';

export function compareMessages(db, rows) {
  const location = setting(db,'highLevelLocation');
  if (!location || !Array.isArray(rows)) throw Error('Missing scope or messages');
  const lookup = db.prepare(`SELECT m.*,c.source_id,l.internet_id
    FROM conversation_messages m
    JOIN conversations t ON t.id=m.conversation_id
    JOIN contacts c ON c.id=t.contact_id
    LEFT JOIN conversation_email_links l ON l.message_id=m.id WHERE m.id=?`);
  const cross = db.prepare('SELECT 1 FROM conversation_email_links WHERE internet_id=? AND message_id<>?');
  const ids = new Set(), internetIds = new Set(), differences = {};
  let added = 0, changed = 0, sourceMissingDirection = 0, targetMissingDirection = 0;
  let linkedOnly = 0, unlinkedLocal = 0, references = 0, unsupported = 0;
  const string = value => typeof value === 'string' ? value : '';
  for (const row of rows) {
    if (row?.locationId !== location ||
        ![row.id,row.contactId,row.conversationId].every(x=>typeof x==='string' && /^[\w-]{1,128}$/.test(x)))
      throw Error('Invalid message scope or identity');
    if (ids.has(row.id)) throw Error('Duplicate source message');
    ids.add(row.id);
    const internet = archivedEmailId(row);
    if (internet && (internetIds.has(internet) || cross.get(internet,row.id)))
      throw Error('Email identity conflict');
    if (internet) internetIds.add(internet);
    const sent = typeof row.dateAdded==='number' ? row.dateAdded : Date.parse(row.dateAdded);
    if (!Number.isSafeInteger(sent) || !Number.isFinite(new Date(sent).getTime()))
      throw Error('Invalid timestamp');
    const files = row.attachments ?? [];
    if (!Array.isArray(files)) throw Error('Invalid attachment list');
    references += files.length;
    unsupported += files.filter(x=>typeof x!=='string'||!x.startsWith('https://')||!URL.canParse(x)).length;
    if (!string(row.direction).trim()) sourceMissingDirection++;
    const existing = lookup.get(row.id);
    if (!existing) { added++; continue; }
    const fields = {source_id:row.contactId,conversation_id:row.conversationId,sent_at:sent,
      channel:string(row.messageType),direction:string(row.direction),status:string(row.status),
      subject:string(row.subject || row.meta?.email?.subject),body:string(row.body),
      content_type:string(row.contentType),attachments:JSON.stringify(files)};
    // A local provider link can exist where the source omits email metadata.
    if (internet) fields.internet_id=internet;
    let mismatch=false;
    for (const [key,value] of Object.entries(fields)) {
      if (existing[key]===value) continue;
      differences[key]=(differences[key]||0)+1;
      mismatch=true;
    }
    if (mismatch) changed++;
  }
  for (const row of db.prepare(`SELECT m.id,m.direction,c.source_id FROM conversation_messages m
      JOIN conversations t ON t.id=m.conversation_id JOIN contacts c ON c.id=t.contact_id`).iterate()) {
    if (!string(row.direction).trim()) targetMissingDirection++;
    if (ids.has(row.id)) continue;
    if (row.source_id) linkedOnly++;
    else unlinkedLocal++;
  }
  return {source:ids.size,sourceOnly:added,linkedDestinationOnly:linkedOnly,
    unlinkedDestinationOnly:unlinkedLocal,changed,differences,sourceMissingDirection,
    targetMissingDirection,attachmentReferences:references,unsupportedAttachments:unsupported};
}
