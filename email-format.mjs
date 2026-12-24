import {recipients} from './outbound-policy.mjs';
export function emailAddress(value) {
  const address = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return address.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}$/i.test(address) ? address : '';
}

export function internetMessageId(value) {
  const bare = typeof value === 'string' ? value.trim().replace(/^<|>$/g, '') : '';
  return bare.length <= 250 && /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+$/.test(bare) ? '<' + bare + '>' : '';
}

export function emailHeaders(message) {
  return Object.fromEntries((message.payload?.headers ?? []).map(({name, value}) => [name.toLowerCase(), value]));
}

export function decodeEmailHeader(value) {
  return value.replace(/(\?=)[ \t\r\n]+(?==\?)/g, '$1')
    .replace(/=\?([^?]+)\?([bq])\?([^?]+)\?=/gi, (encoded, charset, encoding, text) => {
      try {
        const bytes = encoding.toLowerCase() === 'b'
          ? Buffer.from(text, 'base64')
          : Buffer.from(text.replaceAll('_', ' ').replace(/=([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
        return new TextDecoder(charset).decode(bytes);
      } catch { return encoded; }
    });
}

export function emailParticipants(value) {
  return (value ?? '').split(',').map((part) => emailAddress(/<([^<>]+)>/.exec(part)?.[1] ?? part)).filter(Boolean);
}

function subjectHeader(subject) {
  const chunks = [];
  let chunk = '';
  for (const character of subject) {
    if (Buffer.byteLength(chunk + character) > 36) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks.map((part) => '=?UTF-8?B?' + Buffer.from(part).toString('base64') + '?=').join('\r\n ');
}

export function mimeEmail({ from, to, subject, body, messageId, replyId, references = [] }) {
  const headers = [
    'From: ' + from,
    'To: ' + to,
    ...recipients(to).bcc.map(address=>'Bcc: '+address),
    'X-Fenn-Outbound: 1',
    'Subject: ' + subjectHeader(subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: ' + messageId,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  if (replyId) {
    headers.push('In-Reply-To: ' + replyId);
    const chain = [...new Set([...references, replyId])].slice(-12);
    headers.push('References: ' + chain.join('\r\n '));
  }
  const normalized = body.replace(/\r\n|\r|\n/g, '\r\n');
  const encoded = Buffer.from(normalized).toString('base64').match(/.{1,76}/g)?.join('\r\n') ?? '';
  return Buffer.from(headers.join('\r\n') + '\r\n\r\n' + encoded + '\r\n').toString('base64url');
}

export function extractEmailBody(payload) {
  const parts = [];
  function visit(part) {
    if (!part || part.filename) return;
    const mime = part.mimeType;
    if ((mime === 'text/plain' || mime === 'text/html') && part.body?.data && part.body.data.length < 550_000) {
      parts.push({ body:Buffer.from(part.body.data, 'base64url').toString('utf8'), contentType:mime });
    }
    for (const child of part.parts ?? []) visit(child);
  }
  visit(payload);
  return parts.find((part) => part.contentType === 'text/plain' && part.body.trim()) ?? parts[0] ??
    { body:'', contentType:'text/plain' };
}
