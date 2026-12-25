import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomic, setting } from './store.mjs';
import { internetMessageId } from './email-format.mjs';

const sourceId = /^[A-Za-z0-9_-]{1,128}$/;
const identityFields = ['contactId', 'conversationId', 'locationId'];
const historyPattern = /^conversation-history-[A-Za-z0-9_-]+-\d+\.json$/;
const exportPattern = /^messages-(email|non-email)-(unique|(?:complete-)?\d+)\.json$/;
const pageSize = 30;

export function archivedEmailId(message) {
  if (!['TYPE_EMAIL','TYPE_CUSTOM_EMAIL'].includes(message.messageType)) return '';
  return internetMessageId(message.meta?.smtp?.id) || internetMessageId(message.meta?.mailgun?.id);
}

function mergeMessage(messages, row) {
  if (!row || typeof row.id !== 'string' || !sourceId.test(row.id)) {
    throw new Error('A conversation record has an invalid message ID.');
  }
  const merged = messages.get(row.id) ?? Object.create(null);
  for (const key of identityFields) {
    if (merged[key] && row[key] && merged[key] !== row[key]) {
      throw new Error('The archive assigns the same message to different HighLevel records.');
    }
  }
  for (const [key, value] of Object.entries(row)) {
    if (value != null && value !== '' && !(Array.isArray(value) && !value.length)) {
      merged[key] = value;
    }
  }
  messages.set(row.id, merged);
}

export function readConversationArchive(archive) {
  const directory = join(archive, 'conversations');
  const messages = new Map();
  const names = readdirSync(directory).sort();
  const files = [...names.filter((name) => exportPattern.test(name)), ...names.filter((name) => historyPattern.test(name))];
  if (!files.length) throw new Error('No HighLevel message exports were found.');
  for (const name of files) {
    const document = JSON.parse(readFileSync(join(directory, name), 'utf8'));
    const rows = historyPattern.test(name) ? document.messages?.messages : document.messages;
    if (!Array.isArray(rows)) throw new Error('A HighLevel message export has an unexpected format.');
    for (const row of rows) mergeMessage(messages, row);
  }
  return [...messages.values()];
}

function textField(value) {
  return typeof value === 'string' ? value : '';
}

export function importConversations(db, rows, { insertOnly = false } = {}) {
  if (!Array.isArray(rows)) throw new Error('Expected an array of HighLevel messages.');
  const messages = new Map();
  for (const row of rows) mergeMessage(messages, row);
  return atomic(db, () => {
    const location = setting(db, 'highLevelLocation');
    const contactIds = new Map(db.prepare('SELECT source_id, id FROM contacts WHERE source_id IS NOT NULL')
      .all().map((contact) => [contact.source_id, contact.id]));
    const threads = new Map(db.prepare('SELECT id, contact_id FROM conversations')
      .all().map((thread) => [thread.id, thread.contact_id]));
    const messageThreads = new Map(db.prepare('SELECT id, conversation_id FROM conversation_messages')
      .all().map((message) => [message.id, message.conversation_id]));
    const insertThread = db.prepare('INSERT INTO conversations (id, contact_id) VALUES (?, ?)');
    const linkEmail = db.prepare('INSERT OR IGNORE INTO conversation_email_links (message_id,internet_id) VALUES (?,?)');
    const upsertMessage = db.prepare(`
      INSERT INTO conversation_messages (id, conversation_id, sent_at, channel, direction, status, subject, body, content_type, attachments)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET sent_at=excluded.sent_at, channel=excluded.channel,
        direction=excluded.direction, status=excluded.status, subject=excluded.subject, body=excluded.body,
        content_type=excluded.content_type, attachments=excluded.attachments
    `);
    const importedContacts = new Set();
    const importedThreads = new Set();
    let unmatched = 0;
    let added = 0;
    let updated = 0;
    let preserved = 0;
    for (const message of messages.values()) {
      const { id, contactId, conversationId, locationId } = message;
      if (location && locationId !== location) {
        throw new Error('A conversation message belongs to a different HighLevel location.');
      }
      if (typeof contactId !== 'string' || !sourceId.test(contactId) ||
          typeof conversationId !== 'string' || !sourceId.test(conversationId)) {
        throw new Error('A message is missing its HighLevel contact or conversation ID.');
      }
      const contact = contactIds.get(contactId);
      if (!contact) {
        unmatched++;
        continue;
      }
      const owner = threads.get(conversationId);
      const priorThread = messageThreads.get(id);
      if ((owner && owner !== contact) || (priorThread && priorThread !== conversationId)) {
        throw new Error('A conversation or message was assigned to a different contact or thread.');
      }
      if (insertOnly && priorThread) {
        preserved++;
        continue;
      }
      if (insertOnly && message.attachments != null &&
          (!Array.isArray(message.attachments) || message.attachments.some(item =>
            typeof item !== 'string' || !item.startsWith('https://') || !URL.canParse(item)))) {
        throw Error('Review attachment metadata before importing this message.');
      }
      const sent = typeof message.dateAdded === 'number' ? message.dateAdded : Date.parse(message.dateAdded);
      if (!Number.isSafeInteger(sent) || Number.isNaN(new Date(sent).getTime())) {
        throw new Error('A conversation message has an invalid timestamp.');
      }
      if (!owner) {
        insertThread.run(conversationId, contact);
        threads.set(conversationId, contact);
      }
      const attachments = Array.isArray(message.attachments)
        ? message.attachments.filter((item) => typeof item === 'string' && item.startsWith('https://'))
        : [];
      upsertMessage.run(id, conversationId, sent, textField(message.messageType), textField(message.direction),
        textField(message.status), textField(message.subject || message.meta?.email?.subject), textField(message.body),
        textField(message.contentType), JSON.stringify(attachments));
      const originalEmail = archivedEmailId(message);
      if (originalEmail) linkEmail.run(id, originalEmail);
      if (priorThread) updated++;
      else added++;
      importedContacts.add(contact);
      importedThreads.add(conversationId);
    }
    if (insertOnly && unmatched) throw Error('Resolve unmatched message contacts before import.');
    return { ...(insertOnly ? {preserved} : {}), total: messages.size, added, updated, unmatched, contacts: importedContacts.size, conversations: importedThreads.size };
  });
}

const readEnabled=db=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_read_state'").get();
export function markConversationRead(db,{conversationId,messageId}){
 const m=db.prepare('SELECT id,sent_at FROM conversation_messages WHERE conversation_id=? AND id=?').get(conversationId,messageId);if(!m)throw Error('Message not found in conversation');
 db.prepare("INSERT INTO conversation_read_state VALUES(?,?,?) ON CONFLICT(conversation_id) DO UPDATE SET read_at=excluded.read_at,message_id=excluded.message_id WHERE excluded.read_at>conversation_read_state.read_at OR (excluded.read_at=conversation_read_state.read_at AND excluded.message_id>conversation_read_state.message_id)").run(conversationId,m.sent_at,m.id);return {ok:true};}
export function listConversations(db, search, contact, offset) {
  const filter = `WHERE (? = '' OR c.id = ?) AND
    (instr(lower(c.name), ?) OR instr(lower(c.email), ?) OR instr(c.phone, ?))`;
  const args = [contact, contact, search, search, search];
  const { total } = db.prepare(`SELECT count(*) AS total FROM conversations t JOIN contacts c ON c.id = t.contact_id ${filter}`).get(...args);
  const threads = db.prepare(`
    SELECT t.id, c.id AS contactId, c.name, c.email, c.phone, m.sent_at AS sentAt,
      m.channel, substr(m.subject, 1, 160) AS subject,
      ${readEnabled(db)?"(SELECT count(*) FROM conversation_messages i LEFT JOIN conversation_read_state r ON r.conversation_id=i.conversation_id WHERE i.conversation_id=t.id AND i.direction='inbound' AND (r.conversation_id IS NULL OR i.sent_at>r.read_at OR (i.sent_at=r.read_at AND i.id>r.message_id)))":'0'} AS unread
    FROM conversations t JOIN contacts c ON c.id = t.contact_id
    JOIN conversation_messages m ON m.id = (
      SELECT id FROM conversation_messages WHERE conversation_id = t.id ORDER BY sent_at DESC, id DESC LIMIT 1
    )
    ${filter}
    ORDER BY m.sent_at DESC, t.id DESC LIMIT ${pageSize} OFFSET ?
  `).all(...args, offset);
  return { threads, total, offset };
}

export function getConversation(db, id, offset) {
  const contact = db.prepare(`
    SELECT c.id, c.name, c.email, c.phone
    FROM conversations t JOIN contacts c ON c.id = t.contact_id WHERE t.id = ?
  `).get(id);
  if (!contact) return null;
  const items = db.prepare(`
    SELECT id, sent_at AS sentAt, channel, direction, status, subject, body, content_type AS contentType, attachments
    FROM conversation_messages WHERE conversation_id = ? ORDER BY sent_at DESC, id DESC LIMIT ${pageSize + 1} OFFSET ?
  `).all(id, offset);
  return {
    contact,
    messages: items.slice(0, pageSize).reverse().map((item) => ({ ...item, attachments: JSON.parse(item.attachments) })),
    nextOffset: items.length > pageSize ? offset + pageSize : null,
  };
}
