import { googleOAuth } from './google-oauth.mjs';
import { BookingError } from './calendar.mjs';
import { emailAddress } from './email-format.mjs';

const base = 'https://gmail.googleapis.com/gmail/v1/users/me';
const scopes = [
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];

export class GmailError extends BookingError {
  constructor(status, message, deliveryRejected = false) {
    super(status, message);
    this.deliveryRejected = deliveryRejected;
  }
}

export function gmailProvider(db, credentials, secret) {
  async function access(path, token, method = 'GET', body) {
    return fetch(base + path, {
      method, headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json' },
      body:body === undefined ? undefined : JSON.stringify(body), signal:AbortSignal.timeout(15_000),
    }).catch(() => { throw new GmailError(503, 'Gmail did not respond. Check delivery before trying again.'); });
  }
  const oauth = googleOAuth(db, credentials, secret, {
    scopes, tokenSetting:'gmailTokens', label:'Gmail', statePrefix:'gmail.',
    prepareTokens:async (tokens) => {
      const response = await access('/profile', tokens.access_token);
      if (!response.ok) throw new GmailError(503, 'Gmail is unavailable. Check that the Gmail API is enabled and reconnect.');
      const mailbox = emailAddress((await response.json()).emailAddress);
      if (!mailbox) throw new GmailError(400, 'Google did not return a Gmail address.');
      return { ...tokens, mailbox };
    },
  });
  const mailbox = () => oauth.configured ? oauth.tokenField('mailbox') ?? '' : '';

  async function request(path, expected, { method = 'GET', body, allowNotFound = false } = {}) {
    async function run(refresh) {
      let token;
      try { token = await oauth.accessToken(refresh); }
      catch { throw new GmailError(503, 'Reconnect Gmail before sending or refreshing messages.', true); }
      if (mailbox() !== expected) throw new GmailError(409, 'The connected Gmail mailbox changed. Reload the inbox.', true);
      return access(path, token, method, body);
    }
    let response = await run(false);
    if (response.status === 401) response = await run(true);
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) {
      const rejected = response.status >= 400 && response.status < 500 && response.status !== 408;
      throw new GmailError(rejected ? 400 : 503,
        rejected ? 'Gmail rejected the request. Check the mailbox connection and its permissions.' : 'Gmail could not confirm delivery. Check delivery before sending again.', rejected);
    }
    return response.json();
  }

  async function findMessageId(expected, id, sentOnly = false) {
    const q = (sentOnly ? 'in:sent ' : '') + 'rfc822msgid:' + id;
    const list = await request('/messages?' + new URLSearchParams({ q, maxResults:'10' }), expected);
    return list.messages?.length === 1 && !list.nextPageToken ? list.messages[0] : null;
  }

  return {
    configured:oauth.configured, startAuthorization:oauth.startAuthorization, finishAuthorization:oauth.finishAuthorization,
    mailbox, findMessageId,
    async displayName(){
      const address=mailbox();
      if(!address)return '';
      try{
        const entry=await request('/settings/sendAs/'+encodeURIComponent(address),address);
        return entry.sendAsEmail===address?entry.displayName||'':'';
      }catch{return ''}
    },
    async replies(expected,address){
      // Read only candidate metadata. A matching sender alone cannot link a thread.
      const query=new URLSearchParams({q:'from:'+address+' -in:sent',maxResults:'100'});
      const list=await request('/messages?'+query,expected);
      return list.messages||[];
    },
    metadata:(expected, id) => request('/messages/' + encodeURIComponent(id) + '?format=metadata', expected, { allowNotFound:true }),
    thread:(expected, id) => request('/threads/' + encodeURIComponent(id) + '?format=full', expected, { allowNotFound:true }),
    send:(expected, raw, threadId) => request('/messages/send', expected, { method:'POST', body:{ raw, ...(threadId ? { threadId } : {}) } }),
  };
}
