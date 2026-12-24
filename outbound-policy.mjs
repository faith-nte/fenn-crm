import {emailAddress} from './email-format.mjs';

export const auditMailbox='info@m.fenn.digital';

// No caller-supplied CC/BCC. SMTP uses the envelope only. Gmail consumes
// the Bcc header on submission and strips it from recipient copies.
export function recipients(address){
  const to=emailAddress(address);
  if(!to)throw Error('Invalid destination');
  return {to,bcc:to===auditMailbox?[]:[auditMailbox]};
}

export function isOutboundCopy(db,headers,mailbox,id){
  return headers['x-fenn-outbound']==='1' ||
    [mailbox,auditMailbox].includes(emailAddress(headers.from?.match(/<([^<>]+)>/)?.[1]||headers.from)) ||
    !!(id && db.prepare(`SELECT 1 FROM conversation_email_links l JOIN conversation_messages m
      ON m.id=l.message_id WHERE m.direction='outbound' AND l.internet_id=?`).get(id));
}
