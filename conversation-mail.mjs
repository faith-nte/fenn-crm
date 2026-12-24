import {isOutboundCopy} from './outbound-policy.mjs';
import {SmtpError} from './smtp.mjs';
import {communicationAllowed} from './communication-policy.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { atomic } from './store.mjs';
import { BookingError } from './calendar.mjs';
import { decodeEmailHeader, emailAddress, emailHeaders, emailParticipants, extractEmailBody, internetMessageId, mimeEmail } from './email-format.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const providerId = /^[A-Za-z0-9_-]{1,128}$/;
const mailChannels = new Set(['TYPE_EMAIL','TYPE_CUSTOM_EMAIL']);

function headerSubject(value) {
  return typeof value === 'string' ? decodeEmailHeader(value).replace(/[\x00-\x1f\x7f]+/g, ' ').trim() : '';
}

export function conversationMail(db, gmail, smtp) {
  const account = () => {
    const mailbox = gmail.mailbox();
    if (!mailbox) throw new BookingError(409, 'Connect Gmail before sending or refreshing messages.');
    return mailbox;
  };

  function contactFor(contactId, conversationId) {
    const contact = db.prepare('SELECT id,name,email FROM contacts WHERE id=?').get(contactId);
    if (!contact) throw new BookingError(404, 'Contact not found.');
    const email = emailAddress(contact.email);
    if (!email) throw new BookingError(400, 'This contact has no valid email address.');
    if (conversationId && !db.prepare('SELECT id FROM conversations WHERE id=? AND contact_id=?').get(conversationId, contact.id)) {
      throw new BookingError(404, 'Conversation not found for this contact.');
    }
    return { ...contact, email };
  }

  async function originalMessage(mailbox, contact, conversationId, messageId) {
    const parent = db.prepare(`
      SELECT m.channel,m.subject, l.mailbox, l.gmail_id AS gmailId, l.internet_id AS internetId
      FROM conversation_messages m LEFT JOIN conversation_email_links l ON l.message_id=m.id
      WHERE m.id=? AND m.conversation_id=?
    `).get(messageId, conversationId);
    if (!parent || !mailChannels.has(parent.channel)) throw new BookingError(404, 'Original email not found.');
    const internetId = internetMessageId(parent.internetId);
    if (!internetId) return null;
    if(smtp){
      const local=db.prepare('SELECT recipient FROM smtp_history WHERE message_id=?').get(messageId);
      if(local)return local.recipient===contact.email?{subject:parent.subject,internetId,references:[]}:null;
    }
    const found = parent.mailbox === mailbox && parent.gmailId
      ? { id:parent.gmailId }
      : await gmail.findMessageId(mailbox, internetId);
    if (!found) return null;
    const original = await gmail.metadata(mailbox, found.id);
    if (!original || !providerId.test(original.threadId ?? '')) return null;
    const headers = emailHeaders(original);
    const matches = original.labelIds?.includes('SENT')
      ? emailParticipants(headers.to).includes(contact.email)
      : emailParticipants(headers.from).includes(contact.email);
    const subject = headerSubject(headers.subject);
    if (!matches || internetMessageId(headers['message-id']) !== internetId || !subject || subject.length > 200) return null;
    const owner = db.prepare('SELECT conversation_id FROM gmail_conversations WHERE mailbox=? AND gmail_thread=?')
      .get(mailbox, original.threadId)?.conversation_id;
    if (owner && owner !== conversationId) return null;
    return {
      subject, internetId, threadId:original.threadId,
      references:(headers.references?.match(/<[^<>]+>/g) ?? []).map(internetMessageId).filter(Boolean),
    };
  }

  async function reply(contactId, conversationId, messageId) {
    const target = contactFor(contactId, conversationId);
    const original = await originalMessage(account(), target, conversationId, messageId);
    return { canReply:Boolean(original), subject:original?.subject ?? '' };
  }

  function recordMessage({ mailbox, threadId, gmailId, conversationId, sentAt, direction, subject, body, contentType, internetId }) {
    if (!providerId.test(gmailId ?? '') || !providerId.test(threadId ?? '')) throw new Error('Invalid Gmail message reference.');
    const prior = db.prepare('SELECT message_id FROM conversation_email_links WHERE mailbox=? AND gmail_id=?')
      .get(mailbox, gmailId);
    if (prior) return;
    const archive = internetId && db.prepare(`
      SELECT l.message_id FROM conversation_email_links l
      JOIN conversation_messages m ON m.id=l.message_id
      WHERE l.internet_id=? AND l.gmail_id IS NULL AND m.conversation_id=? LIMIT 1
    `).get(internetId, conversationId);
    const id = archive?.message_id ?? 'gmail-' + randomUUID();
    if (!archive) {
      db.prepare(`
        INSERT INTO conversation_messages (id,conversation_id,sent_at,channel,direction,status,subject,body,content_type,attachments)
        VALUES (?,?,?,'TYPE_EMAIL',?,?,?,?,?,'[]')
      `).run(id, conversationId, sentAt, direction, direction === 'outbound' ? 'sent' : 'received', subject, body, contentType);
    }
    db.prepare(`
      INSERT INTO conversation_email_links (message_id,internet_id,mailbox,gmail_id,gmail_thread) VALUES (?,?,?,?,?)
      ON CONFLICT(message_id) DO UPDATE SET mailbox=excluded.mailbox,gmail_id=excluded.gmail_id,gmail_thread=excluded.gmail_thread
    `).run(id, internetId, mailbox, gmailId, threadId);
  }

  function finishSend(delivery, mailbox, contact, subject, body, sent) {
    if (!providerId.test(sent.id ?? '') || !providerId.test(sent.threadId ?? '')) {
      throw new BookingError(503, 'Gmail did not confirm delivery. Check delivery before starting another email.');
    }
    return atomic(db, () => {
      const conversationId = delivery.conversation_id;
      db.prepare('INSERT OR IGNORE INTO conversations (id,contact_id) VALUES (?,?)').run(conversationId, contact.id);
      db.prepare('INSERT OR IGNORE INTO gmail_conversations (mailbox,gmail_thread,conversation_id) VALUES (?,?,?)')
        .run(mailbox, sent.threadId, conversationId);
      const owner = db.prepare('SELECT conversation_id FROM gmail_conversations WHERE mailbox=? AND gmail_thread=?')
        .get(mailbox, sent.threadId)?.conversation_id;
      if (owner !== conversationId) {
        const sameContact = db.prepare('SELECT id FROM conversations WHERE id=? AND contact_id=?').get(owner, contact.id);
        if (!sameContact) throw new BookingError(409, 'Gmail accepted the email, but its thread could not be linked safely.');
        db.prepare('UPDATE gmail_delivery SET conversation_id=? WHERE request_id=?').run(owner, delivery.request_id);
        db.prepare('DELETE FROM conversations WHERE id=? AND NOT EXISTS (SELECT 1 FROM conversation_messages WHERE conversation_id=?) AND NOT EXISTS (SELECT 1 FROM gmail_conversations WHERE conversation_id=?)')
          .run(conversationId, conversationId, conversationId);
      }
      recordMessage({
        mailbox, threadId:sent.threadId, gmailId:sent.id, conversationId:owner, sentAt:Date.now(), direction:'outbound',
        subject, body, contentType:'text/plain', internetId:delivery.internet_id,
      });
      db.prepare("UPDATE gmail_delivery SET state='sent' WHERE request_id=?").run(delivery.request_id);
      return { conversationId:owner };
    });
  }

  async function send(input) {
    const { requestId, contactId, conversationId = '', replyTo = '' } = input;
    const method=input.method??'smtp';
    if(!['smtp','gmail'].includes(method))throw new BookingError(400,'Unknown email method.');
    const mailbox=method==='gmail'?account():smtp?.status().sender;
    const contact = contactFor(contactId, conversationId);
    if(input.expectedRecipient!==undefined&&emailAddress(input.expectedRecipient)!==contact.email)throw new BookingError(409,'Verified recipient changed; delivery stopped.');
    if(input.expectedMailbox!==undefined&&emailAddress(input.expectedMailbox)!==emailAddress(mailbox))throw new BookingError(409,'Approved sender changed; delivery stopped.');
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
    if (!uuid.test(requestId ?? '') || !body || body.length > 20_000 ||
        !subject || subject.length > 200 || /[\r\n\x00-\x1f\x7f]/.test(subject) || (replyTo && !conversationId)) {
      throw new BookingError(400, 'Enter a subject and message before sending.');
    }
    if(input.category||input.automated||input.sendId)throw new BookingError(400,'Only manual messages use the composer.');
    if(method==='gmail'&&smtp&&db.prepare('SELECT 1 FROM smtp_delivery WHERE request_id=?').get(requestId))
      throw new BookingError(409,'Review the existing SMTP attempt before sending.');
    const fingerprint = createHash('sha256').update(JSON.stringify([mailbox, contact.id, conversationId, replyTo, subject, body])).digest('hex');
    const prior = db.prepare('SELECT * FROM gmail_delivery WHERE request_id=?').get(requestId);
    if (prior && method==="gmail") {
      if (prior.fingerprint !== fingerprint) throw new BookingError(409, 'This send attempt belongs to a different message.');
      if (prior.state === 'sent') return { conversationId:prior.conversation_id };
      const result = await gmail.findMessageId(mailbox, prior.internet_id, true);
      if (result) return finishSend(prior, mailbox, contact, subject, body, result);
      throw new BookingError(409, 'Delivery has not been confirmed. Check Gmail Sent or retry this same attempt in a moment.');
    }

    const original = replyTo ? await originalMessage(account(), contact, conversationId, replyTo) : null;
    if (replyTo && (!original || original.subject !== subject)) {
      throw new BookingError(409, 'The original Gmail thread could not be verified. Open the reply again or start a new email.');
    }
    if(!communicationAllowed(db,contact.id,'email',input.category||'transactional',contact.email))throw new BookingError(409,'Communication preference blocks this email.');
    if(method==='smtp'){
      if(!smtp)throw new BookingError(409,'SMTP unavailable. Check Developer Settings.');
      try{
        const result=await smtp.manual({requestId,contactId,subject,body,conversationId,original,
          expectedMailbox:mailbox,expectedRecipient:contact.email});
        return {conversationId:result.conversationId};
      }catch(e){
        if(e instanceof SmtpError)throw new BookingError(409,e.message);
        throw e;
      }
    }
    const delivery = {
      request_id:requestId, conversation_id:conversationId || 'gmail-crm-' + randomUUID(),
      internet_id:'<' + requestId + '@' + mailbox.split('@')[1] + '>',
    };
    const reserved = atomic(db,()=>{
      if(smtp&&db.prepare('SELECT 1 FROM smtp_delivery WHERE request_id=?').get(requestId))
        throw new BookingError(409,'Review the existing SMTP attempt before sending.');
      return db.prepare("INSERT OR IGNORE INTO gmail_delivery VALUES (?,?,?,?,'sending')")
        .run(requestId, fingerprint, delivery.conversation_id, delivery.internet_id);
    });
    if (!reserved.changes) throw new BookingError(409, 'This email is already being sent. Wait a moment and check delivery.');
    const raw = mimeEmail({ from:mailbox, to:contact.email, subject, body, messageId:delivery.internet_id,
      replyId:original?.internetId, references:original?.references });
    let sent;
    try { sent = await gmail.send(mailbox, raw, original?.threadId); }
    catch (error) {
      if (error.deliveryRejected) db.prepare("DELETE FROM gmail_delivery WHERE request_id=? AND state='sending'").run(requestId);
      else throw new BookingError(503, 'Gmail has not confirmed delivery. Retry this same attempt to check Gmail Sent.');
      throw error;
    }
    return finishSend(delivery, mailbox, contact, subject, body, sent);
  }

  async function linkReplies(mailbox,contact,conversationId){
    if(!smtp||!gmail.replies)return;
    const sent=db.prepare(`SELECT l.internet_id,l.message_id FROM smtp_history s
      JOIN conversation_email_links l ON l.message_id=s.message_id
      WHERE s.conversation_id=? AND s.recipient=?`).all(conversationId,contact.email);
    if(!sent.length)return;
    const byId=new Map(sent.map(row=>[row.internet_id,row.message_id]));
    for(const candidate of await gmail.replies(mailbox,contact.email)){
      if(db.prepare('SELECT 1 FROM gmail_conversations WHERE mailbox=? AND gmail_thread=?').get(mailbox,candidate.threadId))continue;
      const message=await gmail.metadata(mailbox,candidate.id);
      if(!message||message.threadId!==candidate.threadId||!providerId.test(message.threadId)||
        message.labelIds?.some(label=>['SENT','SPAM','TRASH','DRAFT'].includes(label)))continue;
      const headers=emailHeaders(message);
      if(isOutboundCopy(db,headers,mailbox,internetMessageId(headers['message-id']))||
        !emailParticipants(headers.from).includes(contact.email))continue;
      const refs=(headers['in-reply-to']||headers.references||'').match(/<[^<>]+>/g)||[];
      const parent=refs.reverse().map(ref=>byId.get(ref)).find(Boolean);
      if(!parent)continue;
      atomic(db,()=>{
        if(db.prepare('INSERT OR IGNORE INTO gmail_conversations VALUES(?,?,?)').run(mailbox,message.threadId,conversationId).changes)
          db.prepare('UPDATE conversation_email_links SET mailbox=?,gmail_thread=? WHERE message_id=?').run(mailbox,message.threadId,parent);
      });
    }
  }

  async function sync(conversationId) {
    const mailbox = account();
    const selected = db.prepare('SELECT contact_id FROM conversations WHERE id=?').get(conversationId);
    if (!selected) throw new BookingError(404, 'Conversation not found.');
    const contact = contactFor(selected.contact_id, conversationId);
    await linkReplies(mailbox,contact,conversationId);
    const threads = db.prepare('SELECT gmail_thread AS id FROM gmail_conversations WHERE mailbox=? AND conversation_id=?')
      .all(mailbox, conversationId);
    for (const { id } of threads) {
      const thread = await gmail.thread(mailbox, id);
      if (!thread) continue;
      atomic(db, () => {
        for (const message of thread.messages ?? []) {
          const headers = emailHeaders(message);
          const direction = message.labelIds?.includes('SENT') ? 'outbound' : 'inbound';
          if(direction==='inbound'&&isOutboundCopy(db,headers,mailbox,internetMessageId(headers['message-id'])))continue;
          const participants = direction === 'outbound' ? emailParticipants(headers.to) : emailParticipants(headers.from);
          if (!participants.includes(contact.email) || message.labelIds?.some((label) => ['DRAFT','TRASH','SPAM'].includes(label))) continue;
          const sentAt = Number(message.internalDate);
          if (!Number.isSafeInteger(sentAt) || sentAt <= 0 || !providerId.test(message.id ?? '')) continue;
          const content = extractEmailBody(message.payload);
          recordMessage({
            mailbox, threadId:id, gmailId:message.id, conversationId, sentAt, direction,
            subject:headerSubject(headers.subject), internetId:internetMessageId(headers['message-id']), ...content,
          });
        }
      });
    }
    return { linked:threads.length };
  }

  return { send, sync, reply };
}
