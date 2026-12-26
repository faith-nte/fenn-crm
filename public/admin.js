import {mountContacts} from './contact-workspace.js';
import {mountGraphWorkspace,mountPreferences} from './workflow-builder.js';
const el = (id) => document.getElementById(id);
const page = {
  '/admin/developer':'developer', '/admin/pipeline':'pipeline', '/admin/marketing':'marketing', '/admin/automation':'automation',
  '/admin/calendar':'calendar', '/admin/conversations':'conversations', '/admin/payments':'payments',
}[location.pathname] || (new URLSearchParams(location.search).get('view') === 'dashboard' ? 'dashboard' : 'contacts');

async function api(segment, data) {
  const response = await fetch('/admin/api/' + segment, data === undefined ? {} : {
    method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function cell(text) {
  const item = document.createElement('td');
  item.textContent = text;
  return item;
}

function status(id, message, failed = false) {
  const p = el(id);
  p.textContent = message;
  p.classList.toggle('error', failed);
}

function textFromValue(value) {
  const html = new DOMParser().parseFromString(String(value ?? ''), 'text/html');
  return html.body.textContent.trim();
}

async function contactsPage(){let composer;
  await mountContacts(el('contact-management-root'),api,async contact=>{
    try{composer??=await setupInboxEmail();await composer.open(contact)}
    catch(e){alert(e.message)}
  })}

async function calendarPage() {
  const settings = await api('settings');
  const form = el('schedule-form');
  const numbers = ['duration','interval','before','after','notice','horizon'];
  for (const name of ['title','timezone','start','end',...numbers]) form.elements[name].value = settings.schedule[name];
  form.elements.enabled.checked = settings.schedule.enabled;
  const weekdayNames = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  for (const day of [1,2,3,4,5,6,0]) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.name = 'day';
    box.value = day;
    box.checked = settings.schedule.days.includes(day);
    label.className = 'check';
    label.append(box,weekdayNames[day]);
    el('weekdays').append(label);
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    const payload = Object.fromEntries(values);
    for (const name of numbers) payload[name] = Number(payload[name]);
    payload.days = values.getAll('day').map(Number);
    payload.enabled = form.elements.enabled.checked;
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true;
    try { await api('settings',payload); status('schedule-status','Booking settings saved.'); }
    catch (error) { status('schedule-status',error.message,true); }
    finally { submit.disabled = false; }
  };
  const connect = el('google-connect');
  connect.hidden = !settings.configured;
  if (settings.connected) connect.textContent = 'Reconnect Google Calendar';
  status('google-status', settings.demo
    ? 'Local test mode. Bookings stay in this test database.'
    : settings.connected ? 'Google Calendar is connected. Choose the calendars to use.'
      : settings.configured ? 'Connect your account to check availability and create appointments.'
        : 'Google OAuth credentials are required on the server before you can connect an account.');
  if (new URLSearchParams(location.search).get('google') === 'failed') {
    status('google-status','Google connection failed. Check your settings or reconnect.',true);
  }

  if (settings.connected) {
    try {
      const calendars = await api('google-calendars');
      const select = el('google-target');
      const conflictList = el('google-conflicts');
      for (const calendar of calendars) {
        if (calendar.writable) select.append(new Option(calendar.summary || calendar.id,calendar.id));
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = calendar.id;
        box.checked = settings.connection?.conflicts.includes(calendar.id) ?? false;
        label.className = 'check';
        label.append(box,calendar.summary || calendar.id);
        conflictList.append(label);
      }
      if (settings.connection?.target) select.value = settings.connection.target;
      if (select.options.length) {
        const picker = el('calendars-form');
        picker.hidden = false;
        picker.onsubmit = async (event) => {
          event.preventDefault();
          const submit = picker.querySelector('button[type=submit]');
          submit.disabled = true;
          try {
            const conflicts = [...conflictList.querySelectorAll('input:checked')].map((box) => box.value);
            await api('google-calendars',{ target:select.value, conflicts });
            status('google-status','Calendar choices saved and availability access verified.');
          } catch (error) { status('google-status',error.message,true); }
          finally { submit.disabled = false; }
        };
      } else status('google-status','Google did not return a writable calendar.',true);
    } catch (error) { status('google-status',error.message,true); }
  }

  try {
      const notifications = await api('notifications');
      const summary = notifications.jobs.map(item => item.channel + ' ' + item.state + ': ' + item.count).join(' · ');
      status('notification-status', 'Email delivery: ' + (notifications.emailEnabled ? 'enabled' : 'disabled') + ' · SMS delivery: ' + (notifications.smsEnabled ? 'enabled' : 'disabled') + (summary ? ' · ' + summary : ' · No queued notifications'));
    } catch { status('notification-status', 'Notification status unavailable.'); }
    const booked = await api('appointments');
  if (!booked.length) status('appointments-status','No appointments have been booked through this CRM yet.');
  const date = new Intl.DateTimeFormat('en-GB',{ timeZone:settings.schedule.timezone,dateStyle:'medium',timeStyle:'short' });
  for (const item of booked) {
    const tr = document.createElement('tr');
    tr.append(cell(date.format(item.starts)),cell([item.name,item.email].join(' · ')),
      cell(item.state === 'confirmed' ? 'Confirmed' : 'Pending Calendar confirmation'));
    el('booking-rows').append(tr);
  }
}

const messageDate = new Intl.DateTimeFormat('en-GB', { dateStyle:'medium', timeStyle:'short' });
const channelLabels = {
  TYPE_EMAIL:'Email', TYPE_CUSTOM_EMAIL:'Email', TYPE_SMS:'SMS', TYPE_CALL:'Call',
  TYPE_LIVE_CHAT:'Live chat', TYPE_LIVE_CHAT_INFO_MESSAGE:'Live chat activity', TYPE_FACEBOOK:'Facebook',
};

function labelForChannel(channel) {
  return channelLabels[channel] || channel.replace(/^TYPE_(?:ACTIVITY_)?/, '').replaceAll('_', ' ').toLowerCase()
    .replace(/^./, (letter) => letter.toUpperCase()) || 'Activity';
}

function messageText(body, contentType) {
  if (contentType.toLowerCase().startsWith('text/plain') ||
    !(/text\/html/i.test(contentType) || /<(?:html|div|p|br|table|span|a)\b/i.test(body))) return body;
  const template = document.createElement('template');
  template.innerHTML = body;
  for (const node of template.content.querySelectorAll('script, style, template, head, title')) node.remove();
  for (const node of template.content.querySelectorAll('br, p, div, li, tr, blockquote, h1, h2, h3, h4')) {
    if (node.tagName === 'BR') node.replaceWith('\n');
    else node.after('\n');
  }
  for (const node of template.content.querySelectorAll('td, th')) node.after(' ');
  return template.content.textContent.replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function renderMessage(message, reply) {
  const item = document.createElement('li');
  item.className = 'inbox-message';
  item.dataset.direction = message.direction;
  const meta = document.createElement('header');
  const label = document.createElement('strong');
  const direction = { inbound:'Received', outbound:'Sent' }[message.direction];
  label.textContent = [labelForChannel(message.channel), direction].filter(Boolean).join(' · ');
  const time = document.createElement('time');
  time.dateTime = new Date(message.sentAt).toISOString();
  time.textContent = messageDate.format(message.sentAt);
  meta.append(label, time);
  item.append(meta);
  if (message.subject) {
    const subject = document.createElement('p');
    subject.className = 'message-subject';
    subject.textContent = message.subject;
    item.append(subject);
  }
  const body = document.createElement('p');
  body.className = 'message-body';
  body.textContent = messageText(message.body, message.contentType) ||
    (message.status ? `Status: ${message.status}` : 'No message text in the export.');
  item.append(body);
  for (const [index, attachment] of message.attachments.entries()) {
    const link = document.createElement('a');
    link.className = 'text-button';
    link.href = attachment;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = `Open attachment ${index + 1} (new tab)`;
    item.append(link);
  }
  if (reply && ['TYPE_EMAIL','TYPE_CUSTOM_EMAIL'].includes(message.channel)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'text-button';
    button.textContent = 'Reply';
    button.onclick = () => reply(message);
    item.append(button);
  }
  return item;
}

async function setupInboxEmail() {
  const { configured, mailbox, gmailName, smtp } = await api('email/settings');
  const connect = el('gmail-connect');
  connect.hidden = !configured;
  if (mailbox) connect.textContent = 'Reconnect Gmail';
  el('email-account-status').textContent = mailbox ? 'Gmail · ' + mailbox : 'Connect Gmail to sync replies.';
  if (new URLSearchParams(location.search).get('gmail') === 'failed') {
    status('email-sync-status', 'Gmail could not be connected. Enable the Gmail API in Google Cloud and allow the requested access.', true);
  }
  const method=el('email-method');
  method.options[1].disabled=!mailbox;
  el('email-bcc').textContent='Automatic BCC · '+smtp.bcc;
  function showSender(){
    const relay=method.value==='smtp';
    const address=relay?smtp.sender:mailbox;
    const name=relay?smtp.senderName:gmailName;
    el('email-from').textContent='From · '+[name,address].filter(Boolean).join(' · ');
    const blocked=relay&&!smtp.manualReady;
    status('email-error',blocked?'SMTP unavailable. '+smtp.delivery+(mailbox?' You can select Gmail manually.':''):'',blocked);
    submit.disabled=blocked||sending||!!draft?.checking;
  }
  method.onchange=showSender;

  const dialog = el('email-dialog');
  document.body.append(dialog);
  const form = el('email-form');
  const submit = el('email-submit');
  const close = el('email-close');
  const search = el('email-contact-search');
  const select = el('email-contact-select');
  const subject = form.elements.subject;
  let draft;
  let searchGeneration = 0;
  let debounce;
  let sending = false;

  async function loadContacts(openDraft) {
    const run = ++searchGeneration;
    try {
      const result = await api('contacts?' + new URLSearchParams({ q:search.value }));
      if (draft !== openDraft || run !== searchGeneration) return;
      select.replaceChildren(new Option('Choose a contact', ''));
      for (const contact of result.contacts) {
        if (contact.email) select.append(new Option(contact.name + ' · ' + contact.email, contact.id));
      }
      status('email-compose-status', select.options.length === 1 ? 'No matching contacts with an email address.' : '');
    } catch (error) {
      if (draft === openDraft && run === searchGeneration) status('email-compose-status', error.message, true);
    }
  }

  search.oninput = () => {
    clearTimeout(debounce);
    searchGeneration++;
    select.replaceChildren(new Option('Searching…', ''));
    const openDraft = draft;
    debounce = setTimeout(() => loadContacts(openDraft), 180);
  };
  close.onclick = () => dialog.close();
  dialog.addEventListener('cancel', (event) => { if (sending) event.preventDefault(); });
  dialog.addEventListener('close', () => { draft = null; });
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!draft || sending) return;
    const contactId = draft.contact?.id || select.value;
    if (!contactId) {
      status('email-compose-status', 'Choose the contact to email.', true);
      return;
    }
    if(method.value==='smtp'&&!smtp.manualReady)return showSender();
    sending = method.disabled = true;
    submit.disabled = close.disabled = true;
    status('email-compose-status', 'Sending email…');
    try {
      const result = await api('email/send', {
        method:method.value, expectedMailbox:method.value==='smtp'?smtp.sender:mailbox, requestId:draft.requestId, contactId, conversationId:draft.conversationId, replyTo:draft.replyTo,
        subject:subject.value, body:form.elements.body.value,
      });
      location.assign('/admin/conversations?' + new URLSearchParams({ thread:result.conversationId, sent:'yes' }));
    } catch (error) {
      status('email-compose-status', error.message, true);
    } finally {
      sending = method.disabled = close.disabled = false;
      showSender();
    }
  };

  async function open(contact = null, conversationId = '', message = null) {
    if (dialog.open || sending) return;
    clearTimeout(debounce);
    const openDraft = { contact, conversationId, requestId:crypto.randomUUID(), replyTo:'' };
    draft = openDraft;
    form.reset();
    subject.readOnly = false;
    submit.disabled = false;
    el('email-recipient-label').hidden = !contact;
    el('email-recipient').value = contact?.email || '';
    el('email-contact-picker').hidden = Boolean(contact);
    select.required = !contact;
    el('email-title').textContent = message ? 'Reply to email' : 'New email';
    method.value='smtp';
    showSender();
    status('email-reply-note', '');
    status('email-compose-status', '');
    if (!contact) select.replaceChildren(new Option('Loading contacts…', ''));
    dialog.showModal();
    if (!contact) await loadContacts(openDraft);
    if (!message) return;
    submit.disabled = true;
    draft.checking=true;
    status('email-reply-note', 'Checking the original email…');
    try {
      const original = await api('email/reply?' + new URLSearchParams({ contact:contact.id, conversation:conversationId, message:message.id }));
      if (draft !== openDraft) return;
      if (original.canReply) {
        subject.value = original.subject;
        subject.readOnly = true;
        draft.replyTo = message.id;
        status('email-reply-note', 'This reply will stay in the original email thread.');
      } else {
        el('email-title').textContent = 'New email';
        subject.value = message.subject && (/^re:/i.test(message.subject) ? message.subject : 'Re: ' + message.subject);
        status('email-reply-note', 'The original email could not be matched in Gmail. Sending will start a new email.');
      }
      draft.checking=false;showSender();
    } catch (error) {
      if (draft === openDraft) status('email-reply-note', error.message, true);
    }
  }

  const compose = el('email-compose');
  compose.hidden = false;
  compose.onclick = () => open();
  return { open,mailbox };
}

async function conversationsPage() {
  const params = new URLSearchParams(location.search);
  const search = params.get('q') ?? '';
  const contact = params.get('contact') ?? '';
  const offset = params.get('offset') ?? '';
  el('conversation-search').value = search;
  if (params.get('sent') === 'yes') status('email-sync-status', 'Email sent.');
  const emailSettings = setupInboxEmail().catch((error) => {
    status('email-sync-status', error.message, true);
    return null;
  });
  el('all-conversations').hidden = !contact;
  params.delete('thread');
  params.delete('sent');
  params.delete('gmail');
  const inboxUrl = (values = {}) => {
    const target = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) target.set(key, value);
    return '/admin/conversations?' + target;
  };
  status('conversation-status', 'Loading conversations…');
  const found = await api('conversations?' + new URLSearchParams({ q:search, contact, offset }));
  const selected = new URLSearchParams(location.search).get('thread') || (contact && found.total === 1 && found.threads[0]?.id);
  const list = el('conversation-list');
  status('conversation-status', found.total
    ? `${found.total} imported conversation${found.total === 1 ? '' : 's'}`
    : search ? 'No matching conversations.' : 'No imported conversations.');
  for (const thread of found.threads) {
    const row = document.createElement('li');
    const link = document.createElement('a');
    link.href = inboxUrl({ thread:thread.id });
    if (thread.id === selected) link.setAttribute('aria-current', 'true');
    const name = document.createElement('strong');
    name.textContent = thread.name;
    const summary = document.createElement('span');summary.className='thread-summary';
    summary.textContent = (thread.unread?'● '+thread.unread+' unread · ':'')+(thread.subject || labelForChannel(thread.channel));
    const time = document.createElement('time');
    time.dateTime = new Date(thread.sentAt).toISOString();
    time.textContent = messageDate.format(thread.sentAt);
    const avatar=document.createElement('span');avatar.className='thread-icon';avatar.setAttribute('aria-hidden','true');avatar.textContent=(thread.name||'C').trim().split(/\s+/).slice(0,2).map(v=>v.charAt(0)).join('').toUpperCase();link.append(avatar,name,summary,time);
    row.append(link);
    list.append(row);
  }
  const previous = el('conversation-previous');
  const next = el('conversation-next');
  previous.hidden = !found.offset;
  previous.href = inboxUrl({ offset:Math.max(0, found.offset - 30) });
  next.hidden = found.offset + found.threads.length >= found.total;
  next.href = inboxUrl({ offset:found.offset + found.threads.length });
  el('conversation-pager').hidden = previous.hidden && next.hidden;
  if (!selected) return;

  el('conversation-inbox').classList.add('has-thread');
  const back = el('thread-back');
  back.href = contact && found.total === 1 ? '/admin/conversations' : inboxUrl();
  back.hidden = false;
  const scroll = el('thread-scroll');
  const messages = el('thread-messages');
  const older = el('older-messages');
  const email = await emailSettings;
  const compose = el('thread-compose');
  const refresh = el('email-sync');
  let selectedContact;
  let nextOffset = 0;
  async function loadMessages() {
    const initial = nextOffset === 0;
    older.disabled = true;
    status('thread-status', initial ? 'Loading messages…' : 'Loading older messages…');
    try {
      const thread = await api('conversations/' + encodeURIComponent(selected) + '?offset=' + nextOffset);
      selectedContact = thread.contact;
      el('thread-contact').textContent = thread.contact.name;
      el('thread-contact-details').textContent = [thread.contact.email, thread.contact.phone].filter(Boolean).join(' · ');
      el('profile-empty').hidden = true;
      el('profile-data').hidden = false;
      el('profile-name').textContent = thread.contact.name || 'Contact';
      el('profile-avatar').textContent = (thread.contact.name || 'C').trim().split(/\s+/).slice(0,2).map(v=>v.charAt(0)).join('').toUpperCase();
      el('profile-email').textContent = thread.contact.email || 'Not recorded';
      el('profile-phone').textContent = thread.contact.phone || 'Not recorded';
      if(initial) void loadProfileContext(thread.contact);
      const scrollOffset = scroll.scrollHeight - scroll.scrollTop;
      const reply = email && selectedContact.email && thread.emailAllowed ? (message) => email.open(selectedContact, selected, message) : null;
      messages.prepend(...thread.messages.map((message) => renderMessage(message, reply)));
      if(initial&&thread.messages.length){const newest=thread.messages.at(-1);await api('conversation-read',{conversationId:selected,messageId:newest.id});const selectedLink=el('conversation-inbox').querySelector('a[aria-current=true]');if(selectedLink){const d=selectedLink.querySelector('.thread-summary');if(d)d.textContent=d.textContent.replace(/^● [0-9]+ unread · /,'')}}
      compose.hidden = !reply;
      refresh.hidden = !email?.mailbox;
      nextOffset = thread.nextOffset;
      older.hidden = nextOffset === null;
      status('thread-status', messages.children.length ? '' : 'No messages in this conversation.');
      scroll.scrollTop = initial ? scroll.scrollHeight : scroll.scrollHeight - scrollOffset;
    } catch (error) {
      status('thread-status', error.message, true);
    } finally {
      older.disabled = false;
    }
  }
  older.onclick = loadMessages;
  compose.onclick = () => email.open(selectedContact, selected);
  refresh.onclick = async () => {
    refresh.disabled = older.disabled = true;
    status('email-sync-status', 'Checking linked Gmail threads…');
    try {
      const result = await api('email/sync', { conversationId:selected });
      if (result.linked) {
        nextOffset = 0;
        messages.replaceChildren();
        await loadMessages();
        status('email-sync-status', 'Gmail replies refreshed.');
      } else {
        status('email-sync-status', 'This conversation will link to Gmail after you send an email from the inbox.');
      }
    } catch (error) { status('email-sync-status', error.message, true); }
    finally { refresh.disabled = older.disabled = false; }
  };
  await loadMessages();
}

async function paymentsPage() {
  status('subscription-status', 'Loading subscriptions…');
  const { subscriptions, exportedAt } = await api('subscriptions');
  el('subscription-rows').replaceChildren();
  if (exportedAt) {
    el('subscription-source').textContent = 'GoHighLevel snapshot · ' + messageDate.format(new Date(exportedAt));
  }
  const dates = new Intl.DateTimeFormat('en-GB', { dateStyle:'medium', timeZone:'Europe/London' });
  for (const entry of subscriptions) {
    const contact = cell(entry.customer || 'Unknown contact');
    if (entry.email) {
      const email = document.createElement('small');
      email.textContent = entry.email;
      contact.append(email);
    }
    const product = cell(entry.product || 'Subscription');
    if (entry.provider) {
      const provider = document.createElement('small');
      provider.textContent = entry.provider === 'stripe' ? 'Stripe' : entry.provider;
      if (entry.providerId) provider.textContent += ' · ' + entry.providerId;
      product.append(provider);
    }
    const money = new Intl.NumberFormat('en-GB', { style:'currency', currency:entry.currency });
    const unit = 10 ** money.resolvedOptions().maximumFractionDigits;
    const amount = money.format(entry.amountMinor / unit);
    const cycle = entry.intervalCount === 1 ? entry.interval : `${entry.intervalCount} ${entry.interval}s`;
    const label = entry.status.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase());
    const row = document.createElement('tr');
    row.append(contact, product, cell(entry.interval ? `${amount} / ${cycle}` : amount),
      cell(entry.endsAtPeriod ? label + ' · Ends after this period' : label),
      cell(entry.periodEnd ? dates.format(new Date(entry.periodEnd)) : '—'));
    const action=document.createElement('td');
    if(entry.provider==='stripe'&&/^sub_[A-Za-z0-9]+$/.test(entry.providerId||'')){
      const edit=document.createElement('button');edit.type='button';edit.className='outline';edit.textContent='Edit subscription';
      edit.addEventListener('click',()=>openSubscriptionEditor('imported',entry.providerId,paymentsPage));action.append(edit);
    }else action.textContent='—';
    row.append(action);
    if(entry.verifiedAt){const note=document.createElement('small');note.textContent='Stripe verified '+dates.format(new Date(entry.verifiedAt));row.cells[3].append(note);}
    el('subscription-rows').append(row);
  }
  status('subscription-status', subscriptions.length
    ? ''
    : 'No current subscriptions are available in the CRM.');
}

function workspaceUI() {
 const body=document.body, collapse=el('collapse-sidebar'), theme=el('theme-switch'), dialog=el('quick-nav-dialog');
 const pref=(key)=>{try{return localStorage.getItem(key)}catch{return null}};
 const save=(key,value)=>{try{localStorage.setItem(key,value)}catch{}};
 const setTheme=dark=>{body.classList.toggle('ws-dark',dark);theme.textContent=dark?'Light mode':'Dark mode';theme.setAttribute('aria-pressed',String(dark));save('fenn-theme',dark?'dark':'light')};
 const setCollapsed=collapsed=>{body.classList.toggle('ws-collapsed',collapsed);collapse.setAttribute('aria-expanded',String(!collapsed));collapse.setAttribute('aria-label',collapsed?'Expand sidebar':'Collapse sidebar');collapse.title=collapse.getAttribute('aria-label');save('fenn-sidebar',collapsed?'collapsed':'expanded')};
 setTheme(pref('fenn-theme')==='dark');setCollapsed(pref('fenn-sidebar')==='collapsed');
 collapse.addEventListener('click',()=>setCollapsed(!body.classList.contains('ws-collapsed')));
 theme.addEventListener('click',()=>setTheme(!body.classList.contains('ws-dark')));
 el('workspace-page').textContent=({developer:'Developer Settings',dashboard:'Dashboard',contacts:'Contacts',conversations:'Conversations',calendar:'Calendar',payments:'Payments',pipeline:'Pipeline',marketing:'Marketing',automation:'Automation'})[page]||'CRM';
 const filter=el('quick-filter'), links=[...el('quick-nav-list').querySelectorAll('a')];
 const match=()=>{
   for(const a of links)a.hidden=!a.textContent.toLowerCase().includes(filter.value.trim().toLowerCase());
   el('quick-empty').hidden=links.some(a=>!a.hidden);
 };
 filter.addEventListener('input',match);
 filter.addEventListener('keydown',e=>{
   if(e.key==='Escape'){e.preventDefault();dialog.close();return}
   const first=links.find(a=>!a.hidden);
   if(!first||e.isComposing)return;
   if(e.key==='Enter'){e.preventDefault();first.click()}
   if(e.key==='ArrowDown'){e.preventDefault();first.focus()}
 });
 const open=()=>{if(!dialog.open){filter.value='';match();dialog.showModal();filter.focus()}}; el('quick-nav-open').addEventListener('click',open);
 document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();open()}});
}
async function integrationHealth() {
 const chip=(id,value,state)=>{el(id).textContent=value;el(id).dataset.health=state};
 await Promise.allSettled([
 api('settings').then(d=>chip('health-google',d.connected?'Connected':'Not connected',d.connected?'good':'warn')).catch(()=>chip('health-google','Unavailable','warn')),
 api('developer/email').then(d=>chip('health-smtp',d.ready?'Enabled':'Blocked',d.ready?'good':'warn')).catch(()=>chip('health-smtp','Unavailable','warn')),
 api('email/settings').then(d=>chip('health-gmail',d.mailbox?'Connected':'Not connected',d.mailbox?'good':'warn')).catch(()=>chip('health-gmail','Unavailable','warn')),
 api('notifications').then(d=>{chip('health-email',d.emailEnabled?'Enabled':'Disabled',d.emailEnabled?'good':'warn');chip('health-sms',d.smsEnabled?'Enabled':'Disabled',d.smsEnabled?'good':'warn');const jobs=Array.isArray(d.jobs)?d.jobs:[];el('health-queue').textContent=jobs.length?jobs.map(j=>j.channel+' '+j.state+': '+j.count).join(' · '):'No notification jobs recorded.'}).catch(()=>{chip('health-email','Unavailable','warn');chip('health-sms','Unavailable','warn');el('health-queue').textContent='Notification status unavailable.'})
 ]);
}
async function loadProfileContext(contact) {
 const tags=el('profile-tags'), history=el('profile-history'), activity=el('profile-activity');
 try {
 const d=await api('contacts/'+encodeURIComponent(contact.id));
 history.textContent=(Number.isFinite(d.conversations)?d.conversations:'Unknown')+' conversations';
 activity.textContent=(Array.isArray(d.notes)?d.notes.length:0)+' notes · '+(Array.isArray(d.tasks)?d.tasks.length:0)+' tasks';
 if(d.dnd||d.preferences.providerBlock||d.preferences.global||d.preferences.legacyGlobal||d.preferences.email||d.preferences.legacyEmail) activity.textContent+=' · Do not disturb';
 tags.replaceChildren();
 if(!d.tags.length)tags.textContent='No tags';
 for(const t of d.tags){const span=document.createElement('span');span.className='profile-tag';span.textContent=t;tags.append(span)}
 } catch {history.textContent='Unavailable';activity.textContent='Unavailable';tags.textContent='Unavailable'}
}

async function dashboardPage() {
  void integrationHealth();
  const metric = (id, value) => { el(id).textContent = Number.isFinite(value) ? String(value) : 'Unavailable'; };
  const item = (list, title, subtitle, href) => {
    const li = document.createElement('li');
    const wrap = document.createElement(href ? 'a' : 'div');
    if (href) wrap.href = href;
    const name = document.createElement('strong'); name.textContent = title;
    const sub = document.createElement('small'); sub.textContent = subtitle;
    wrap.append(name, sub); li.append(wrap); list.append(li);
  };
  const fallback = (list, text) => { list.replaceChildren(); const li = document.createElement('li'); li.className = 'muted'; li.textContent = text; list.append(li); };
  await Promise.allSettled([
    api('contacts?' + new URLSearchParams({q:'',offset:0})).then(data => metric('metric-contacts',data.total)).catch(() => metric('metric-contacts',NaN)),
    api('conversations?' + new URLSearchParams({q:'',contact:'',offset:0})).then(data => {
      metric('metric-conversations',data.total);
      const list = el('dashboard-conversations'); list.replaceChildren();
      for (const t of data.threads.slice(0,5)) item(list,t.name || 'Contact',t.subject || labelForChannel(t.channel),'/admin/conversations?thread=' + encodeURIComponent(t.id));
      if (!data.threads.length) fallback(list,'No conversations yet.');
    }).catch(() => { metric('metric-conversations',NaN); fallback(el('dashboard-conversations'),'Could not load conversations.'); }),
    api('appointments').then(data => {
      const upcoming = data.filter(a => a.state === 'confirmed' && new Date(a.starts).getTime() >= Date.now()).sort((a,b)=>new Date(a.starts)-new Date(b.starts));
      metric('metric-bookings',upcoming.length);
      const list = el('dashboard-bookings'); list.replaceChildren();
      const fmt = new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'Europe/London'});
      for (const a of upcoming.slice(0,5)) item(list,a.name || 'Appointment',fmt.format(new Date(a.starts)));
      if (!upcoming.length) fallback(list,'No upcoming confirmed bookings.');
    }).catch(() => { metric('metric-bookings',NaN); fallback(el('dashboard-bookings'),'Could not load appointments.'); }),
    api('subscriptions').then(data=>metric('metric-subscriptions',data.subscriptions.length)).catch(()=>metric('metric-subscriptions',NaN))
  ]);
}

async function pipelinePage() {
 const labels={new:'New enquiry',qualified:'Qualified',consultation:'Consultation booked',proposal:'Proposal sent',won:'Won',lost:'Lost'};
 const board=el('pipeline-board'), summary=el('pipeline-summary'), dialog=el('pipeline-dialog'), form=el('pipeline-create'), select=el('pipeline-contact');
 const gbp=new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP'});
 const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
 const load=async()=>{try{
 status('pipeline-status','Loading opportunities…');
 const [data,report]=await Promise.all([api('growth/opportunities'),api('growth/report')]);
 summary.replaceChildren();board.replaceChildren();
 for(const r of report){const c=node('div',undefined,'card metric');c.append(node('span',labels[r.stage]),node('strong',String(r.count)),node('small',r.amount_minor===null?'Value not recorded':gbp.format(r.amount_minor/100)+' recorded'));summary.append(c);}
 for(const stage of Object.keys(labels)){const section=node('section',undefined,'pipeline-column');section.append(node('h2',labels[stage]));const items=data.filter(o=>o.stage===stage);
 for(const o of items){const card=node('article',undefined,'card pipeline-card');card.append(node('strong',o.title),node('p',o.contact_name,'muted'),node('p',o.amount_minor===null?'Value not recorded':gbp.format(o.amount_minor/100)));
 const label=node('label','Move to');const s=node('select');s.setAttribute('aria-label','Stage for '+o.title);for(const key of Object.keys(labels)){const opt=node('option',labels[key]);opt.value=key;s.append(opt)}s.value=o.stage;label.append(s);const reason=node('input');reason.placeholder='Lost reason';reason.setAttribute('aria-label','Lost reason for '+o.title);reason.hidden=s.value!=='lost';reason.value=o.lost_reason||'';s.addEventListener('change',()=>{reason.hidden=s.value!=='lost'});const btn=node('button','Save stage','outline');btn.type='button';btn.addEventListener('click',async()=>{btn.disabled=true;try{await api('growth/move',{id:o.id,expectedVersion:o.version,stage:s.value,lostReason:reason.value});await load()}catch(e){status('pipeline-status',e.message,true);btn.disabled=false}});card.append(label,reason,btn);section.append(card)}
 if(!items.length)section.append(node('p','No opportunities','muted pipeline-empty'));board.append(section)}
 status('pipeline-status',data.length?data.length+' opportunities shown':'No opportunities yet.');
 }catch(e){status('pipeline-status',e.message,true)}};
 let generation=0;const find=async()=>{let g=++generation;try{const d=await api('contacts?'+new URLSearchParams({q:el('pipeline-search').value,offset:0}));if(g!==generation)return;select.replaceChildren(new Option('Choose contact',''));for(const c of d.contacts)select.add(new Option(c.name+(c.email?' · '+c.email:''),c.id))}catch(e){status('pipeline-create-status',e.message,true)}};
 let timer;el('pipeline-search').addEventListener('input',()=>{clearTimeout(timer);timer=setTimeout(find,200)});
 let requestId;el('pipeline-new').addEventListener('click',()=>{form.reset();requestId=crypto.randomUUID();status('pipeline-create-status','');dialog.showModal();void find()});
 form.addEventListener('submit',async e=>{e.preventDefault();const btn=form.querySelector('button[type=submit]');btn.disabled=true;try{const v=el('pipeline-value').value;await api('growth/opportunities',{id:requestId,contactId:select.value,title:el('pipeline-title').value,amountMinor:v===''?null:Math.round(Number(v)*100)});dialog.close();await load()}catch(e){status('pipeline-create-status',e.message,true)}finally{btn.disabled=false}});
 await load();
}

workspaceUI();
el(page).hidden = false;
el(page + '-link').setAttribute('aria-current','page');
try {
  if (page === 'developer') await developerPage();
  else if (page === 'calendar') await calendarPage();
  else if (page === 'conversations') await conversationsPage();
  else if (page === 'payments'){await Promise.allSettled([paymentsPage(),stripeBillingPage()]);}
  else if (page === 'dashboard') await dashboardPage();
  else if(page==='pipeline'){await pipelinePage();await reportingTools();}
  else if(page==='marketing')await marketingPage();
  else if(page==='automation'){await automationPage();mountWebcare();await mountGraphWorkspace(el('graph-workspace'),api);}
  else await contactsPage();
} catch (error) {
  status({
    developer:'smtp-status',calendar:'schedule-status', conversations:'conversation-status', contacts:'contact-management-root', payments:'subscription-status', marketing:'marketing-status', automation:'automation-status', pipeline:'pipeline-status', dashboard:'health-queue',
  }[page], error.message, true);
}

async function reportingTools(){
  const area=el('growth-report'), exportButton=el('growth-export');
  if(!area||!exportButton)return;
  const make=(tag,content,cls)=>{const n=document.createElement(tag);if(content!==undefined)n.textContent=String(content);if(cls)n.className=cls;return n};
  const form=make('form',undefined,'fenn-report-filter');
  const dates=['From','To'].map(name=>{const label=make('label',name+' (UTC)'), input=make('input');input.type='date';input.name=name.toLowerCase();label.append(input);form.append(label);return input});
  const apply=make('button','Apply dates');apply.type='submit';form.append(apply);
  const preset=make('select');preset.setAttribute('aria-label','Date range preset');
  for(const [value,name] of [['all','All time'],['7','Last 7 days'],['30','Last 30 days'],['custom','Custom dates']])preset.add(new Option(name,value));
  form.prepend(preset);area.before(form);
  const names={new:'New enquiry',qualified:'Qualified',consultation:'Consultation booked',proposal:'Proposal sent',won:'Won',lost:'Lost'};
  const money=v=>v===null?'Not valued':new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP'}).format(v/100);
  const percent=v=>v===null?'Unavailable':(v*100).toFixed(1)+'%';
  let generation=0, csvRows=null;
  const display=v=>v===null||v===undefined?'Unavailable':String(v);
  function render(report){
    area.replaceChildren();csvRows=[['Date from (UTC)',report.range.from??'All time'],['Date to (UTC)',report.range.to??'All time']];
    const metrics=make('div',undefined,'growth-metrics');
    for(const [name,value] of [['Contacts in range',report.contacts],['All-time contacts',report.contactsAllTime],['Bookings created',report.bookingCount],['Open opportunities',report.open],['Won',report.won],['Lost',report.lost],['Win rate (current closed cohort)',percent(report.winRate)]]){
      const cell=make('div');cell.append(make('small',name),make('strong',display(value)));metrics.append(cell);csvRows.push(['Summary',name,display(value)]);
    }
    area.append(metrics);
    function section(title,headers,data,barIndex=null){
      const details=make('details',undefined,'fenn-report-section');details.open=true;details.append(make('summary',title));
      if(!data.length){details.append(make('p','No recorded rows in this period.','muted'));csvRows.push([title,'No recorded rows']);area.append(details);return}
      if(barIndex!==null){const max=Math.max(1,...data.map(r=>Number(r[barIndex])));for(const row of data){const line=make('div',undefined,'growth-report-row'),bar=make('progress');bar.max=max;bar.value=Number(row[barIndex]);bar.setAttribute('aria-label',row[0]+': '+row[barIndex]);line.append(make('span',row[0]),bar,make('span',row[barIndex]));details.append(line)}}
      const wrap=make('div',undefined,'fenn-report-table'),table=make('table'),caption=make('caption',title),head=make('thead'),tr=make('tr'),body=make('tbody');
      wrap.tabIndex=0;wrap.setAttribute('role','region');wrap.setAttribute('aria-label',title+' table');
      for(const h of headers){const th=make('th',h);th.scope='col';tr.append(th)}head.append(tr);
      for(const row of data){const tr=make('tr');for(const item of row)tr.append(make('td',display(item)));body.append(tr)}
      table.append(caption,head,body);wrap.append(table);details.append(wrap);area.append(details);csvRows.push([title,...headers],...data.map(r=>[title,...r.map(display)]));
    }
    section('Pipeline stage breakdown',['Stage','Count','Valued','GBP amount'],report.stages.map(r=>[names[r.stage]??r.stage,r.count,r.valued,money(r.amount_minor)]),1);
    section('Recorded stage movements',['From','To','Distinct moved','Distinct exited','Share of exits'],report.conversions.map(r=>[names[r.from_stage]??r.from_stage,names[r.to_stage]??r.to_stage,r.count,r.denominator,percent(r.count/r.denominator)]));
    section('Forward stage conversion',['From','To','Recorded entrants','Converted','Conversion rate'],report.forwardConversions.map(r=>[names[r.from_stage],names[r.to_stage],r.entered,r.converted,percent(r.rate)]));
    section('Recorded won/lost transitions',['Stage','Distinct opportunities'],report.closedEvents.map(r=>[names[r.stage],r.count]));
    section('Booking outcomes (current state)',['State','Count'],report.bookings.map(r=>[r.state,r.count]),1);
    section('Bookings created by day',['UTC day','Count'],report.bookingDays.map(r=>[r.day,r.count]));
    section('Booking email jobs by due date',['Current outcome','Count'],report.bookingEmail.map(r=>[r.state,r.count]),1);
    section('Billing email jobs by creation date',['Mode','Current outcome','Count'],report.billingEmail.map(r=>[r.mode,r.state,r.count]));
    section('Campaign drafts created',['State','Drafts','Selected candidates'],report.campaigns.map(r=>[r.state,r.count,r.candidates]));
    section('Campaign draft drilldown',['Campaign','State','Selected candidates'],report.campaignDetails.map(r=>[r.title,r.state,r.candidates]));
    const notes=make('details',undefined,'fenn-report-section');notes.open=true;notes.append(make('summary','Measurement notes'));const list=make('ul');for(const note of report.limitations){list.append(make('li',note));csvRows.push(['Measurement note',note])}notes.append(list);area.append(notes);
  }
  async function load(){
    const seq=++generation;csvRows=null;exportButton.disabled=true;status('growth-report-status','Loading report…');
    const q=new URLSearchParams();for(const input of dates)if(input.value)q.set(input.name,input.value);
    try{const report=await api('growth/report-summary?'+q);if(seq!==generation)return;render(report);exportButton.disabled=false;status('growth-report-status','Report updated.')}
    catch(e){if(seq===generation){area.replaceChildren();status('growth-report-status',e.message,true)}}
  }
  form.addEventListener('submit',e=>{e.preventDefault();preset.value=dates.some(i=>i.value)?'custom':'all';load()});
  for(const input of dates)input.addEventListener('change',()=>{preset.value='custom';generation++;exportButton.disabled=true;csvRows=null;status('growth-report-status','Apply dates to update report.')});
  preset.addEventListener('change',()=>{if(preset.value==='custom'){dates[0].focus();return}if(preset.value==='all'){dates.forEach(i=>i.value='')}else{const now=new Date();dates[1].value=now.toISOString().slice(0,10);dates[0].value=new Date(now.getTime()-(Number(preset.value)-1)*86400000).toISOString().slice(0,10)}load()});
  exportButton.addEventListener('click',()=>{if(!csvRows)return;const quote=v=>{let s=String(v??'');if(/^(?:\s*[=+@-]|[\t\r])/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"'};const csv=csvRows.map(r=>r.map(quote).join(',')).join('\r\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const a=make('a');a.href=url;a.download='fenn-report.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)});
  await load();
}

async function stripeBillingPage(){
 const make=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
 let connection={connected:false,mode:'test'},records=[],draftId=crypto.randomUUID(),seq=0,timer;
 const currency=n=>new Intl.NumberFormat('en-GB',{style:'currency',currency:'GBP'}).format(n/100);
 const pretty=s=>String(s||'unknown').replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
 const labelKind=k=>k==='invoice'?'Invoice':'Subscription';
 const check=async()=>{try{connection=await api('billing/status');el('billing-connection').textContent=connection.connected?'Connected · '+connection.mode.toUpperCase()+' mode':'Not connected · '+connection.mode.toUpperCase()+' mode';el('billing-connection-help').textContent=connection.connected?(connection.mode==='test'?'Test mode: use synthetic recipients only. No real payments.':'Live mode: actions affect your Stripe account. Review recipient and amount before confirming.')+(connection.webhookConfigured?' Webhook secret configured.':' Automatic webhook reconciliation not configured; use Refresh.'):'Local drafts are available. A server-side Stripe key is required before creating Stripe invoices or checkout links.';render()}catch(e){status('billing-list-status',e.message,true)}};
 let events=[];
 const agenda=make('section',undefined,'billing-panel');
 agenda.append(make('h3','Upcoming payments calendar'),make('p','Invoice send times and first subscription payments · UK time. Save a draft, then choose when to bill.','muted'));
 const entries=make('div'),feedback=make('p');
 feedback.setAttribute('role','status');
 agenda.append(entries,feedback);
 el('billing-metrics').after(agenda);
 const uk=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/London',dateStyle:'short',timeStyle:'short'});
 const local=ms=>uk.format(ms).replace(' ','T');
 function timeValue(value){
   const utc=Date.parse(value+'Z');
   const matches=[utc,utc-3600000].filter(t=>Number.isFinite(t)&&local(t)===value);
   if(matches.length!==1)throw Error('Choose an unambiguous UK time outside the clock change.');
   return matches[0];
 }
 function button(label,fn){
   const b=make('button',label,'outline');b.type='button';b.onclick=fn;return b;
 }
 function controls(r,area,edit=false){
   const invoice=r.kind==='invoice',email=r.email||r.contact_email;
   const summary=[r.mode.toUpperCase(),r.name||r.contact_name,email,r.description,
     currency(r.amount_minor)+(invoice?' due in '+r.days_due+' days':' per '+r.period)].join(' · ');
   const form=make('form',undefined,'billing-actions');form.hidden=true;
   const label=make('label',invoice?'Send invoice (UK time)':'Subscription start (UK time)');
   const when=make('input');when.type='datetime-local';when.required=true;
   if(edit)when.value=local(r.due);
   label.append(when);form.append(label);
   const fields={};
   if(edit&&invoice){
     for(const [key,title,value,attrs] of [
       ['description','Service',r.description,{maxLength:200}],
       ['amount','Amount (£)',r.amount_minor/100,{type:'number',min:0.5,max:999999.99,step:0.01}],
       ['days','Payment due (days)',r.days_due,{type:'number',min:1,max:90}]
     ]){
       const field=make('label',title);
       fields[key]=Object.assign(make('input'),attrs,{required:true,value});
       field.append(fields[key]);form.append(field);
     }
   }
   const consent=make('input');consent.type='checkbox';consent.required=!invoice;
   if(!invoice){
     const approval=make('label',' I confirm the customer authorised recurring charges to their default payment method.');
     approval.prepend(consent);form.append(approval);
   }
   const message=make('span');message.setAttribute('role','status');
   async function submit(operation){
     try{
       const due=operation==='schedule'?timeValue(when.value):undefined;
       const action=operation==='cancel'?'Cancel this schedule?':(invoice?'Finalise and queue invoice email':'Start recurring card payments')+
         (due?' on '+local(due).replace('T',' ')+' UK time':' now')+'?';
       const terms=edit&&invoice&&operation==='schedule'?{description:fields.description.value,
         amountMinor:Math.round(Number(fields.amount.value)*100),daysDue:Number(fields.days.value)}:undefined;
       const updated=terms?'\nNew terms · '+terms.description+' · '+currency(terms.amountMinor)+' due in '+terms.daysDue+' days':'';
       if(!window.confirm(action+'\n'+summary+updated+(r.mode==='test'?'\nTest mode. No real payment or email.':'')))return;
       await api('billing/calendar',{id:r.id,email,revision:r.revision||0,operation,confirmation:operation,due,terms,authorised:consent.checked});
       feedback.textContent=operation==='cancel'?'Schedule cancelled.':operation==='now'?'Queued for processing. Check Automation for email status.':'Schedule saved.';
       await load();
     }catch(e){message.textContent=e.message}
   }
   if(invoice&&!edit)area.append(button('Send now',()=>submit('now')));
   area.append(button(edit?'Edit schedule':invoice?'Schedule for later':'Set start date',()=>{form.hidden=!form.hidden}));
   if(edit)area.append(button('Cancel schedule',()=>submit('cancel')));
   const save=button(edit?'Save changes':'Schedule');save.type='submit';
   form.append(save);
   form.onsubmit=e=>{e.preventDefault();submit('schedule')};
   area.append(form,message);
 }
 function calendar(){
   entries.replaceChildren();
   let day='';
   for(const r of events){
     const [date,time]=local(r.due).split('T');
     if(day!==date){
       day=date;
       entries.append(make('h4',new Date(r.due).toLocaleDateString('en-GB',{dateStyle:'full',timeZone:'Europe/London'})));
     }
     const item=make('article',undefined,'billing-record');
     item.append(make('strong',time+' · '+r.name+' · '+currency(r.amount_minor)+(r.period?' / '+r.period:'')),
       make('p',[r.description,r.mode.toUpperCase(),pretty(r.state),r.note].filter(Boolean).join(' · '),'muted'));
     if(r.state==='scheduled')controls(r,item,true);
     entries.append(item);
   }
   if(!events.length)entries.append(make('p','No upcoming billing events.','muted'));
 }
 agenda.prepend(button('Refresh calendar',()=>load()));
 const load=async()=>{try{[records,events]=await Promise.all([api('billing/records'),api('billing/calendar')]);calendar();render();}catch(e){status('billing-list-status',e.message,true)}};
 const search=async()=>{const mine=++seq;try{const d=await api('contacts?'+new URLSearchParams({q:el('billing-search').value,offset:0}));if(mine!==seq)return;const target=el('billing-contact'),previous=target.value;target.replaceChildren(new Option('Choose contact',''));for(const c of d.contacts)if(c.email)target.add(new Option(c.name+' · '+c.email,c.id));if([...target.options].some(o=>o.value===previous))target.value=previous}catch(e){status('billing-form-status',e.message,true)}};
 const change=()=>{const isInvoice=el('billing-kind').value==='invoice';el('billing-due-label').hidden=!isInvoice;el('billing-due').disabled=!isInvoice;el('billing-period-label').hidden=isInvoice;el('billing-period').disabled=isInvoice;};
 function render(){
  const metrics=el('billing-metrics');metrics.replaceChildren();
  for(const [name,value] of [['Local drafts',records.filter(r=>r.status==='local_draft').length],['Open invoices',records.filter(r=>r.kind==='invoice'&&r.status==='open').length],['Active subscriptions',records.filter(r=>r.kind==='subscription'&&r.status==='active').length]]){
   const box=make('div',undefined,'billing-stat');box.append(make('span',name,'muted'),make('strong',String(value)));metrics.append(box);
  }
  const area=el('billing-records');area.replaceChildren();const filter=el('billing-filter').value;
  for(const r of records.filter(r=>filter==='all'||r.kind===filter)){
   const box=make('article',undefined,'billing-record');const top=make('div',undefined,'billing-record-top'),title=make('div');title.append(make('strong',r.description),make('span',r.contact_name+' · '+labelKind(r.kind)+' · '+r.mode.toUpperCase(),'muted'));top.append(title,make('strong',currency(r.amount_minor)+(r.kind==='subscription'?' / '+r.period:''),'billing-record-amount'));box.append(top);
   const badge=make('span',pretty(r.status),'billing-state');box.append(badge);const actions=make('div',undefined,'billing-actions');
   const event=events.find(item=>item.id===r.id);
   if(event){badge.textContent=pretty(event.state);area.append(box);continue}
   const enabled=connection.connected&&connection.mode===r.mode;
   if(r.status==='local_draft'&&enabled)controls(r,actions);
   const add=(label,operation,description)=>{const b=make('button',label,'outline');b.type='button';b.disabled=!enabled;b.addEventListener('click',async()=>{if(operation!=='refresh'&&!window.confirm(description+'\n\n'+r.contact_name+' ('+r.contact_email+') · '+currency(r.amount_minor)+' · '+r.mode.toUpperCase()+' mode. Continue?'))return;b.disabled=true;try{await api('billing/action',{id:r.id,operation,confirmation:operation});status('billing-list-status','Billing record updated.');await load()}catch(e){status('billing-list-status',e.message,true)}finally{b.disabled=!enabled}});actions.append(b)};
   if(r.status!=='cancelled'&&(!r.provider_id||r.status==='preparing_invoice'))add(r.kind==='invoice'?'Create Stripe draft':'Create checkout link','prepare',r.kind==='invoice'?'Create a draft invoice in Stripe. Nothing is sent.':'Create a hosted subscription checkout link. An enabled billing workflow can queue the invitation.');
   if(r.kind==='invoice'&&r.status==='stripe_draft')add('Finalise invoice','finalize','Finalise this invoice in Stripe so it can be paid. An enabled billing workflow can queue the invoice email.');
   if(r.provider_id)add('Refresh status','refresh','');
   if(r.kind==='subscription'&&r.subscription_id){
     const edit=make('button','Edit subscription','outline');edit.type='button';
     edit.addEventListener('click',()=>openSubscriptionEditor('managed',r.id,load));actions.append(edit);
   }
   if(r.hosted_url){const link=make('a',r.kind==='invoice'?'Open hosted invoice':'Open checkout link','outline');try{const u=new URL(r.hosted_url);if(u.protocol==='https:'&&['invoice.stripe.com','pay.stripe.com','checkout.stripe.com'].includes(u.hostname)){link.href=u.href;link.target='_blank';link.rel='noopener noreferrer';actions.append(link);const copy=make('button','Copy link','outline');copy.type='button';copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(u.href);status('billing-list-status','Link copied. Nothing was sent.')}catch{status('billing-list-status','Could not copy link. Open the hosted page instead.',true)}});actions.append(copy)}}catch{}}
   if(r.sent_at)box.append(make('small','Invoice sent: '+new Date(r.sent_at).toLocaleString('en-GB'),'muted'));
   box.append(actions);area.append(box);
  }
  if(!area.children.length)area.append(make('p','No billing records yet. Save a draft to get started.','muted billing-empty'));
 }
 el('billing-kind').addEventListener('change',change);el('billing-search').addEventListener('input',()=>{clearTimeout(timer);timer=setTimeout(search,250)});el('billing-filter').addEventListener('change',render);el('billing-check').addEventListener('click',check);
 el('billing-draft').addEventListener('submit',async e=>{e.preventDefault();const b=e.target.querySelector('button[type=submit]');b.disabled=true;try{await api('billing/draft',{id:draftId,kind:el('billing-kind').value,contactId:el('billing-contact').value,description:el('billing-description').value,amountMinor:Math.round(Number(el('billing-amount').value)*100),daysDue:Number(el('billing-due').value),period:el('billing-period').value,templateId:el('billing-template').value});draftId=crypto.randomUUID();e.target.reset();change();status('billing-form-status','Draft saved. Choose a send or start date under Billing records. No payment or email was sent.');await load();await search()}catch(e){status('billing-form-status',e.message,true)}finally{b.disabled=false}});
 change();await Promise.all([check(),load(),search(),loadBillingTemplates()]);
}

// Existing subscription editor: shared for CRM-created and imported subscriptions.
async function openSubscriptionEditor(source, id, onUpdated) {
  const existing=document.getElementById('subscription-editor-dialog');
  if(existing)existing.remove();
  const makeEl=(tag,text,cls)=>{
    const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;
  };
  const modal=makeEl('dialog',undefined,'subscription-editor-dialog');
  modal.id='subscription-editor-dialog';
  modal.setAttribute('aria-labelledby','subscription-editor-title');
  const content=makeEl('div',undefined,'subscription-editor-content');
  const header=makeEl('div',undefined,'subscription-editor-header');
  const heading=makeEl('h2','Edit subscription');heading.id='subscription-editor-title';
  const close=makeEl('button','Close','outline');close.type='button';
  close.addEventListener('click',()=>modal.close());
  header.append(heading,close);
  const body=makeEl('div',undefined,'subscription-editor-body');
  const notice=makeEl('p','Loading subscription…','subscription-editor-notice');notice.setAttribute('role','status');
  body.append(notice);
  content.append(header,body);modal.append(content);document.body.append(modal);
  modal.addEventListener('close',()=>modal.remove(),{once:true});
  modal.showModal();
  const money=(minor,currency='gbp')=>{
    try {const f=new Intl.NumberFormat('en-GB',{style:'currency',currency:currency.toUpperCase()});return f.format(minor/10**f.resolvedOptions().maximumFractionDigits);}
    catch{return '—';}
  };
  const cadence=(interval,count)=>count===1?interval:count+' '+interval+'s';
  const renewal=(date)=>date?new Date(date).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}):'Not available';
  const pretty=(value)=>String(value||'Unknown').replaceAll('_',' ').replace(/^./,x=>x.toUpperCase());
  const showError=(error)=>{notice.textContent=error.message||'Unable to complete this action.';notice.classList.add('error');};
  const request=(operation,fields={})=>api('billing/subscription-editor',{operation,source,id,...fields});
  function stripeLink(view) {
    if(!view.dashboardUrl)return null;
    try {
      const url=new URL(view.dashboardUrl);
      if(url.protocol!=='https:'||url.hostname!=='dashboard.stripe.com'||!/^\/acct_[A-Za-z0-9]+\/(test\/)?subscriptions\/sub_[A-Za-z0-9]+$/.test(url.pathname))return null;
      const link=makeEl('a','Open in Stripe','outline subscription-editor-link');link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';return link;
    }catch{return null;}
  }
  function summary(view) {
    const section=makeEl('section',undefined,'subscription-editor-summary');
    const top=makeEl('div',undefined,'subscription-editor-top');
    const title=makeEl('strong',view.description||'Subscription');const tag=makeEl('span',view.mode.toUpperCase()+' · '+pretty(view.status),'billing-state');
    top.append(title,tag);section.append(top);
    const grid=makeEl('dl',undefined,'subscription-editor-grid');
    for(const [label,value] of [
      ['Recurring subtotal',money(view.amountMinor,view.currency)+' / '+cadence(view.interval,view.intervalCount)],
      ['Period ends',renewal(view.periodEnd)],['Renewal',view.endsAtPeriod?'Ends at period end':'Renews automatically'],
      ['Data source',view.verified?'Verified in Stripe':'Imported / saved record']
    ]){
      const pair=makeEl('div');pair.append(makeEl('dt',label),makeEl('dd',value));grid.append(pair);
    }
    section.append(grid);return section;
  }
  function field(form,label,control,hint){
    const wrapper=makeEl('label',undefined,'subscription-editor-field');wrapper.append(makeEl('span',label),control);
    if(hint)wrapper.append(makeEl('small',hint,'muted'));form.append(wrapper);return control;
  }
  let view;
  async function load(){
    notice.classList.remove('error');notice.textContent='Loading subscription…';body.replaceChildren(notice);
    try{view=await request('inspect');if(!modal.open)return;render(view);}catch(error){showError(error);}
  }
  function render(current){
    notice.textContent='';notice.classList.remove('error');body.replaceChildren(summary(current),notice);
    const fallback=stripeLink(current);
    if(!current.editable){
      notice.textContent=current.reason||'This subscription must be managed in Stripe.';
      const actions=makeEl('div',undefined,'subscription-editor-actions');if(fallback)actions.append(fallback);
      const refresh=makeEl('button','Refresh details','outline');refresh.type='button';refresh.addEventListener('click',load);actions.append(refresh);body.append(actions);return;
    }
    const form=makeEl('form',undefined,'subscription-editor-form');
    const description=makeEl('input');description.type='text';description.required=true;description.maxLength=200;description.value=current.description;
    const price=makeEl('input');price.type='number';price.min='0.50';price.max='999999.99';price.step='0.01';price.required=true;price.value=(current.unitAmount/100).toFixed(2);
    const quantity=makeEl('input');quantity.type='number';quantity.min='1';quantity.max='999';quantity.step='1';quantity.required=true;quantity.value=String(current.quantity);
    const frequency=makeEl('input');frequency.readOnly=true;frequency.value=cadence(current.interval,current.intervalCount);
    const renew=makeEl('select');for(const [label,value] of [['Renew automatically','false'],['Cancel at period end','true']]){const o=makeEl('option',label);o.value=value;renew.append(o);}renew.value=String(current.endsAtPeriod);
    field(form,'Description',description,'Updates this subscription only, not the shared Stripe product.');
    field(form,'Unit price (£)',price);field(form,'Quantity',quantity);field(form,'Billing frequency',frequency,'To change frequency, use Stripe’s review flow. It may charge immediately.');
    field(form,'Renewal setting',renew);
    const actions=makeEl('div',undefined,'subscription-editor-actions');
    const review=makeEl('button','Review changes','primary');review.type='submit';actions.append(review);if(fallback)actions.append(fallback);form.append(actions);
    form.addEventListener('submit',async event=>{
      event.preventDefault();notice.textContent='Reviewing changes with Stripe…';notice.classList.remove('error');review.disabled=true;
      try{
        const plan=await request('preview',{description:description.value,unitAmount:Math.round(Number(price.value)*100),quantity:Number(quantity.value),interval:current.interval,intervalCount:current.intervalCount,endsAtPeriod:renew.value==='true'});
        if(modal.open)renderReview(plan,current);
      }catch(error){showError(error);}finally{review.disabled=false;}
    });
    body.append(form);
  }
  function renderReview(plan,current){
    notice.textContent='';notice.classList.remove('error');
    const review=makeEl('section',undefined,'subscription-editor-review');
    review.append(makeEl('h3','Review billing change'),makeEl('p',plan.effect,'muted'));
    const compare=makeEl('dl',undefined,'subscription-editor-grid');
    const data=[
      ['Current subtotal',money(plan.before.amountMinor)+' / '+cadence(plan.before.interval,plan.before.intervalCount)],
      ['New subtotal',money(plan.after.amountMinor)+' / '+cadence(plan.after.interval,plan.after.intervalCount)],
      ['Current description',plan.before.description],['New description',plan.after.description],
      ['Quantity',String(plan.before.quantity)+' → '+String(plan.after.quantity)],
      ['Renewal',plan.after.endsAtPeriod?'Cancel at '+renewal(plan.after.periodEnd):'Keep renewal on '+renewal(plan.after.periodEnd)]
    ];
    for(const [label,value] of data){const pair=makeEl('div');pair.append(makeEl('dt',label),makeEl('dd',value));compare.append(pair);}
    review.append(compare);
    const check=makeEl('input');check.type='checkbox';const confirm=makeEl('label',undefined,'subscription-editor-confirm');confirm.append(check,makeEl('span',plan.mode==='live'?'I confirm these changes to the real Stripe subscription.':'I confirm these changes to the sandbox subscription.'));
    review.append(confirm);
    const actions=makeEl('div',undefined,'subscription-editor-actions');const apply=makeEl('button',plan.mode==='live'?'Apply live update':'Apply test update','primary');apply.disabled=true;apply.type='button';
    const back=makeEl('button','Back to edit','outline');back.type='button';back.addEventListener('click',()=>render(current));actions.append(apply,back);review.append(actions);
    check.addEventListener('change',()=>apply.disabled=!check.checked);
    apply.addEventListener('click',async()=>{
      if(!check.checked)return;apply.disabled=true;back.disabled=true;check.disabled=true;close.disabled=true;notice.textContent='Applying and verifying with Stripe…';
      try{
        const result=await request('apply',{token:plan.token,confirmation:'apply'});
        if(!result.ok)throw new Error('Stripe has not confirmed the change.');
        render(result.subscription);notice.textContent='Subscription updated and verified in Stripe.';
        if(onUpdated)await onUpdated();
      }catch(error){showError(error);back.disabled=false;check.disabled=false;}finally{close.disabled=false;}
    });
    body.replaceChildren(summary(current),review,notice);
  }
  await load();
}

async function refreshBillingNotices(){
 const statusNode=el('billing-notice-status'),grid=el('billing-notice-templates');
 if(!statusNode)return;
 const refresh=el('billing-notice-refresh'); if(refresh)refresh.onclick=refreshBillingNotices;
 const node=(tag,txt,cls)=>{const n=document.createElement(tag);n.textContent=txt;if(cls)n.className=cls;return n};
 try{
  const s=await api('billing/notifications');
  statusNode.textContent=s.active?'Live customer delivery enabled':'Live delivery paused · Stripe test events are verified without sending';
  const checks=el('billing-notice-connections');checks.replaceChildren();
  for(const [label,ok] of [['Stripe sandbox',s.testConnected],['Live Stripe access',s.liveConfigured],['Live webhook',s.webhookConfigured],['Customer portal',s.portalConfigured],['SMTP delivery',s.mailConnected],['Approved sender',s.mailboxMatches]])checks.append(node('span',label+' · '+(ok?'Ready':'Pending'),ok?'notice-ready':'notice-pending'));
  el('billing-notice-counts').textContent=(s.counts.length?s.counts.map(c=>c.mode+' '+c.state+': '+c.count).join(' · '):'No billing email events yet')+(s.scanError?' · '+s.scanError:'');
  if(!grid)return;
  grid.replaceChildren();for(const t of s.templates){
   const button=node('button','','billing-notice-template');button.type='button';
   button.append(node('strong',t.label),node('small',t.trigger,'muted'),node('span','Preview email','billing-notice-open'));
   button.onclick=()=>{for(const b of grid.children)b.setAttribute('aria-pressed','false');button.setAttribute('aria-pressed','true');el('billing-notice-subject').textContent=t.subject;el('billing-notice-body').textContent=t.body;el('billing-notice-preview').hidden=false};
   button.setAttribute('aria-pressed','false');grid.append(button);
  }
 }catch(e){statusNode.textContent='Could not load billing notifications: '+e.message;}
}

function marketingNode(tag,value,cls){
 const n=document.createElement(tag);if(value!==undefined)n.textContent=value;if(cls)n.className=cls;return n;
}
async function loadBillingTemplates(){
 try{const {templates}=await api('marketing/templates');const select=el('billing-template');select.replaceChildren(new Option('Use workflow default',''));for(const t of templates.filter(x=>x.kind==='transactional'))select.add(new Option(t.name,t.id));}catch(e){status('billing-form-status','Templates unavailable. Default workflow can still be used.');}
}
async function eventView(area){
 const [events,failed]=await Promise.all([api('automation/events'),api('automation/dead-letters')]);
 const details=marketingNode('details');
 details.append(marketingNode('summary','Event history · '+failed.length+(failed.length===100?'+':'')+' dead letters'));
 for(const item of failed){
  const line=marketingNode('p',item.type+' · '+item.id+' · '+item.reason+' · ');
  const button=marketingNode('button','Replay');
  button.type='button';
  button.onclick=async()=>{
   if(!confirm('Retry this failed event using its original delivery key? '+item.id))return;
   button.disabled=true;
   try{
    await api('automation/replay',{eventId:item.id,expectedReplay:item.replays,confirmation:'REPLAY'});
    await historyView('automation-history');
   }catch{button.textContent='Replay unavailable. Refresh history.'}
  };
  line.append(button);details.append(line);
 }
 const table=marketingNode('table'),head=marketingNode('tr');
 for(const label of ['Time','Event','State','Retries','Replays','Reason','Correlation ID','Event ID'])head.append(marketingNode('th',label));
 table.append(head);
 for(const e of events){
  const row=marketingNode('tr');
  for(const value of [new Date(e.at).toLocaleString('en-GB'),e.type,e.status,Math.max(0,e.attempt-1),e.replay,e.reason||'—',e.correlation_id,e.event_id])
   row.append(marketingNode('td',value));
  table.append(row);
 }
 const wrap=marketingNode('div',undefined,'table-wrap');
 wrap.append(table);details.append(wrap);area.append(details);
}
async function historyView(id){
 const area=el(id),rows=await api('automation/history');area.replaceChildren();
 if(id==='automation-history')await eventView(area);
 if(!rows.length){area.append(marketingNode('p','No workflow executions recorded yet.','muted'));return}
 const table=marketingNode('table'),head=marketingNode('thead'),h=marketingNode('tr');
 for(const t of ['Time','Trigger','State','Reason'])h.append(marketingNode('th',t));head.append(h);table.append(head);
 const body=marketingNode('tbody');for(const r of rows){const tr=marketingNode('tr');for(const v of [new Date(r.created_at).toLocaleString('en-GB'),r.trigger.replaceAll('_',' '),r.state,r.reason||'—'])tr.append(marketingNode('td',v));body.append(tr)}table.append(body);const wrap=marketingNode('div',undefined,'table-wrap');wrap.append(table);area.append(wrap);
}
async function marketingPage(){
 const filter=el('folder-filter'),form=el('template-form'),folderForm=el('folder-form');
 const buttons=[...document.querySelectorAll('[data-marketing-tab]')];
 let current,items=[],folders=[],manageId,field=el('template-body'),dirty=false;
 const guard=()=>!dirty||confirm('Discard changes to this template?');
 const report=(e,id='template-status')=>status(id,e.message,true);
 const showPreview=async(id,version)=>{
  try{
   const d=await api('marketing/preview?'+new URLSearchParams({id,version}));
   if(current?.id!==id)return;
   el('template-preview-subject').textContent=d.subject;
   el('template-preview-body').textContent=d.body;
   el('template-preview-area').hidden=false;
  }catch(e){report(e)}
 };
 const path=id=>{
  const names=[];
  for(let f=folders.find(x=>x.id===id);f&&names.length<folders.length;f=folders.find(x=>x.id===f.parent_id))names.unshift(f.name);
  return names.join(' / ')||'Unfiled';
 };
 function render(){
  el('folder-edit').disabled=!folders.some(f=>f.id===filter.value);
  const list=el('template-list'),q=el('template-search').value.toLowerCase().trim();
  list.replaceChildren();
  for(const t of items){
   if(filter.value!=='all'&&filter.value!=='archived'&&(t.folder_id||'')!==filter.value)continue;
   if(![t.name,t.subject,t.body,path(t.folder_id)].join(' ').toLowerCase().includes(q))continue;
   const b=marketingNode('button',undefined,'outline marketing-template-row');
   b.type='button';b.setAttribute('aria-pressed',String(t.id===current?.id));
   b.append(marketingNode('strong',t.name),marketingNode('small',path(t.folder_id)+' · '+t.kind+' · v'+t.version));
   b.onclick=()=>{if(guard())edit(t).catch(e=>report(e))};
   list.append(b);
  }
  if(!list.childElementCount)list.append(marketingNode('p','No matching templates.','muted'));
 }
 const selectedFolder=()=>folders.find(f=>f.id===filter.value)?.id||'';
 let generation=0;
 async function load(scope=filter.value||'all'){
  const seq=++generation;
  const result=await api('marketing/templates'+(scope==='archived'?'?archived=1':''));
  if(seq!==generation)return;
  items=result.templates;folders=result.folders;
  folders.sort((a,b)=>path(a.id).localeCompare(path(b.id)));
  const choices=()=>folders.map(f=>new Option(path(f.id),f.id));
  filter.replaceChildren(new Option('All templates','all'),new Option('Unfiled',''),...choices(),new Option('Archived templates','archived'));
  filter.value=scope;
  if(filter.selectedIndex<0)filter.value='all';
  const prev=el('template-folder').value;
  el('template-folder').replaceChildren(new Option('Unfiled',''),...choices());
  if(folders.some(x=>x.id===prev))el('template-folder').value=prev;
  el('template-variables').replaceChildren(...result.variables.map(v=>new Option('{{'+v+'}}',v)));
  render();
 }
 async function edit(t){
  current=t;form.reset();dirty=false;field=el('template-body');
  status('template-status','');render();
  el('template-heading').textContent=t?t.name:'New template';
  for(const key of ['name','subject','body'])el('template-'+key).value=t?.[key]||'';
  el('template-kind').value=t?.kind||'marketing';
  el('template-folder').value=t?t.folder_id||'':selectedFolder();
  for(const control of form.elements)control.disabled=Boolean(t?.archived);
  el('template-kind').disabled=!!t;
  for(const id of ['template-duplicate','template-preview','template-archive'])el(id).disabled=!t;
  el('template-archive').textContent=t?.archived?'Restore':'Archive';
  el('template-test').disabled=!t||!!t.archived;
  el('template-preview-area').hidden=true;el('template-history').replaceChildren();
  if(!t)return;
  const versions=await api('marketing/template-history?'+new URLSearchParams({id:t.id}));
  if(current!==t)return;
  for(const v of versions){
   const b=marketingNode('button','Version '+v.version+' · '+new Date(v.created_at).toLocaleString('en-GB'),'outline');
   b.type='button';b.onclick=()=>showPreview(t.id,v.version);el('template-history').append(b);
  }
 }
 function manage(folder){
  manageId=folder?.id;folderForm.hidden=false;status('folder-status','');
  el('folder-name').value=folder?.name||'';
  el('folder-archive').hidden=!folder;
  el('folder-parent').replaceChildren(new Option('Top level',''),...folders.filter(f=>f.id!==manageId).map(f=>new Option(path(f.id),f.id)));
  el('folder-parent').value=folder?folder.parent_id||'':selectedFolder();
  el('folder-name').focus();
 }
 el('folder-new').onclick=()=>manage();
 el('folder-edit').onclick=()=>manage(folders.find(f=>f.id===filter.value));
 el('folder-close').onclick=()=>{folderForm.hidden=true};
 folderForm.onsubmit=async e=>{
  e.preventDefault();
  try{
   const r=await api('marketing/library',{operation:manageId?'editFolder':'createFolder',id:manageId,name:el('folder-name').value,parentId:el('folder-parent').value});
   folderForm.hidden=true;await load(r.id);
   if(!current)el('template-folder').value=r.id;
  }catch(e){report(e,'folder-status')}
 };
 el('folder-archive').onclick=async()=>{
  if(!confirm('Archive this folder and move its templates to Unfiled?'))return;
  try{await api('marketing/library',{operation:'archiveFolder',id:manageId});folderForm.hidden=true;await load('all')}
  catch(e){report(e,'folder-status')}
 };
 filter.onchange=()=>{folderForm.hidden=true;load(filter.value).catch(e=>report(e))};
 el('template-search').oninput=render;
 let originals=[];
 async function sourceLibrary(upload){
  const load=el('source-load');load.disabled=true;
  try{
   let file;
   if(upload){
    const selected=el('source-file').files[0];
    if(!selected||selected.size>4194304)throw Error('Select a review file up to 4 MiB.');
    file=JSON.parse(await selected.text());
    if(file?.format!=='fenn.template-review.v1')throw Error('Choose a Fenn template review file.');
   }
   originals=await api('marketing/source-templates',file);
   el('source-select').replaceChildren(...originals.map((r,i)=>new Option(r.folder+' / '+r.name,i)));
   el('source-open').disabled=!originals.length;
   status('source-status',originals.length+' source templates in review.');
  }catch(e){report(e,'source-status')}finally{load.disabled=false}
 }
 el('source-review').ontoggle=e=>{if(e.target.open)sourceLibrary(false)};
 el('source-load').onclick=()=>sourceLibrary(true);
 el('source-open').onclick=async()=>{
  const row=originals[el('source-select').value];if(!row||!guard())return;
  await edit(null);
  el('template-name').value=row.name;
  el('template-body').value=row.body.replaceAll('{{contact.first_name}}','{{name}}').replaceAll('{{contact.name}}','{{full_name}}');
  dirty=true;status('template-status','Add a subject and check all variables, links and wording before saving.');
  el('template-subject').focus();
 };
 el('template-new').onclick=()=>{if(guard()){edit(null);el('template-name').focus()}};
 form.oninput=()=>{dirty=true};
 for(const id of ['template-subject','template-body'])el(id).onfocus=e=>{field=e.target};
 el('template-insert').onclick=()=>{
  field.setRangeText('{{'+el('template-variables').value+'}}',field.selectionStart,field.selectionEnd,'end');
  dirty=true;field.focus();
 };
 async function saved(t){
  el('template-search').value='';
  await load(t.folder_id||'all');await edit(t);status('template-status','Saved version '+t.version+'.');
 }
 form.onsubmit=async e=>{
  e.preventDefault();
  try{
   await saved(await api('marketing/templates',{id:current?.id,expectedVersion:current?.version,name:el('template-name').value,
    kind:el('template-kind').value,folderId:el('template-folder').value,subject:el('template-subject').value,body:el('template-body').value}));
  }catch(e){report(e)}
 };
 el('template-archive').onclick=async()=>{
  if(!guard()||!confirm(current.archived?'Restore this template?':'Archive this template and keep its history?'))return;
  try{
   await api('marketing/library',{operation:current.archived?'restoreTemplate':'archiveTemplate',id:current.id,expectedVersion:current.version});
   await load(filter.value);await edit(null);
  }catch(e){report(e)}
 };
 el('template-duplicate').onclick=async()=>{
  if(!guard())return;
  try{await saved(await api('marketing/duplicate',{id:current.id}))}catch(e){report(e)}
 };
 el('template-preview').onclick=()=>showPreview(current.id,current.version);
 el('template-test').onclick=async()=>{
  if(!confirm('Send the saved version to the approved owner mailbox only?'))return;
  const button=el('template-test');button.disabled=true;
  try{
   await api('marketing/test',{templateId:current.id,version:current.version,requestId:crypto.randomUUID(),confirmation:'SEND TEST'});
   status('template-status','Owner test sent.');
  }catch(e){report(e)}finally{button.disabled=!current||!!current.archived}
 };
 el('marketing-delivery').ontoggle=()=>{if(el('marketing-delivery').open)historyView('marketing-history').catch(e=>report(e,'marketing-status'))};
 async function tab(name){
  const campaignArea=el('marketing-campaigns');
  if(!campaignArea.hidden&&campaignArea.canLeave&&!campaignArea.canLeave())return;
  status('marketing-status','');
  for(const b of buttons){
   const selected=b.dataset.marketingTab===name;
   el('marketing-'+b.dataset.marketingTab).hidden=!selected;
   b.setAttribute('aria-pressed',String(selected));
  }
  try{
   if(name==='statistics')await window.marketingStats(el('marketing-statistics'),api);
   if(name==='campaigns')await window.marketingCampaigns(el('marketing-campaigns'),api);
  }catch(e){report(e,'marketing-status')}
 }
 for(const b of buttons)b.onclick=()=>tab(b.dataset.marketingTab);
 await Promise.all([load('all').then(()=>edit(null)),tab('statistics')]);
}
async function automationPage(){
 const {templates}=await api('marketing/templates'),items=templates;
 let rows=[],triggers=[],current=null,busy=false,dirty=false;
 const area=el('workflow-list'),editor=el('automation-editor'),form=el('automation-form');
 const buttons=[...form.querySelectorAll('[data-automation-operation]')];
 const title=s=>s[0].toUpperCase()+s.slice(1);
 const triggerName=id=>triggers.find(t=>t.id===id)?.label||id;
 const allowClose=()=>!dirty||confirm('Discard unsaved automation changes?');
 const options=(select,values)=>select.replaceChildren(...values.map(([value,label])=>new Option(label,value)));
 function filters(){
  const q=el('automation-search').value.trim().toLowerCase(),filter=el('automation-filter').value;
  const visible=rows.filter(d=>(filter==='all'||filter==='current'&&d.status!=='archived'||filter===d.status)&&[d.name,d.description,triggerName(d.trigger),d.template_name,d.status].join(' ').toLowerCase().includes(q));
  el('automation-count').textContent=visible.length+' of '+rows.length;
  options(el('automation-select'),[['','Choose an automation'],...visible.map(d=>[d.id,d.name+' · '+title(d.status)])]);
  el('automation-select').value=visible.some(d=>d.id===current?.id)?current.id:'';
  area.replaceChildren();
  if(!visible.length){area.append(marketingNode('p','No automations match your filters.','muted'));return}
  const table=marketingNode('table',undefined,'automation-table'),head=marketingNode('thead'),h=marketingNode('tr');
  for(const label of ['Automation','Event trigger','Template / action','Status']){const th=marketingNode('th',label);th.scope='col';h.append(th)}head.append(h);table.append(head);
  const body=marketingNode('tbody');
  for(const d of visible){const tr=marketingNode('tr');if(current?.id===d.id&&!editor.hidden)tr.className='automation-selected';
   const name=marketingNode('td'),b=marketingNode('button',d.name,'outline automation-row-name');b.type='button';b.onclick=()=>{if(allowClose())edit(d)};name.append(b);
   const event=marketingNode('td',triggerName(d.trigger)),template=marketingNode('td',d.action==='send_sms'?'SMS (draft only)':d.action==='review'?'Internal review':d.template_name||'Unavailable'),state=marketingNode('td');
   state.append(marketingNode('span',title(d.status),'automation-pill automation-'+d.status));tr.append(name,event,template,state);body.append(tr);
  }table.append(body);const wrap=marketingNode('div',undefined,'table-wrap');wrap.append(table);area.append(wrap);
 }
 const generic=()=>el('automation-trigger').value.includes('.');
 function controls(){
  const isCrm=generic(),opp=isCrm&&el('automation-trigger').value.startsWith('opportunity.'),appointment=['appointment.booked','appointment.rescheduled'].includes(el('automation-trigger').value);
  const action=el('automation-action').value,timing=el('automation-timing').value,template=el('automation-template').value;
  options(el('automation-action'),isCrm?[['review','Internal review'],['send_email','Send email (approval required)']]:[['send_email','Send email'],['send_sms','Send SMS (draft only)']]);
  el('automation-action').value=(isCrm?['review','send_email']:['send_email','send_sms']).includes(action)?action:isCrm?'review':'send_email';
  options(el('automation-timing'),[['immediate','Immediately'],['delayed','After a delay'],...(appointment?[['before_appointment','Before appointment']]:[])]);
  el('automation-timing').value=timing==='before_appointment'&&!appointment?'immediate':timing||'immediate';
  options(el('automation-template'),[['','Choose a template'],...items.filter(t=>isCrm||t.kind==='transactional').map(t=>[t.id,t.name])]);el('automation-template').value=template;
  const email=el('automation-action').value==='send_email',delayed=el('automation-timing').value!=='immediate';
  el('automation-template-label').hidden=!email;el('automation-template').required=email;
  el('automation-delay-label').hidden=!delayed;el('automation-delay').required=delayed;el('automation-delay').max=isCrm?129600:10080;
  el('automation-stage-label').hidden=!opp;el('automation-billing-condition-label').hidden=isCrm;el('automation-amount-label').hidden=isCrm;el('automation-amount').required=!isCrm;
  el('automation-action-note').textContent=isCrm?'Email requires individual owner approval and separate delivery activation. Internal review never sends.':action==='send_sms'?'SMS can be saved and simulated, but billing SMS delivery is not configured.':'Only transactional templates are available for billing events. Delayed jobs are revalidated before delivery.';
 }
  function edit(d){
  current=d;dirty=false;form.reset();editor.hidden=false;el('automation-preview').hidden=true;
  el('automation-heading').textContent=d?d.name:'Create Automation';
  el('automation-editor-status').textContent=d?title(d.status)+(d.status==='active'?' · Pause before changing configuration.':d.status==='archived'?' · Read-only; duplicate to reuse.':''):'New automations are saved as draft.';
  el('automation-name').value=d?.name||'';el('automation-description').value=d?.description||'';
  el('automation-trigger').value=d?.trigger||triggers[0]?.id||'';el('automation-condition').value=d?.condition_kind||'any';el('automation-amount').value=((d?.min_amount||0)/100).toFixed(2);
  controls();el('automation-stage').value=d?.crm_stage||'';el('automation-action').value=d?.action||'send_email';el('automation-template').value=d?.template_id||'';el('automation-timing').value=d?.crm_timing==='before_appointment'?'before_appointment':d?.delay_seconds?'delayed':'immediate';el('automation-delay').value=d?.delay_seconds?d.delay_seconds/60:1;
  const locked=d?.status==='active'||d?.status==='archived';el('automation-fields').disabled=locked;el('automation-trigger').disabled=!!d?.id.startsWith('legacy:');
  el('automation-save').hidden=locked;el('automation-save').textContent=d?'Save changes':'Save draft';
  for(const b of buttons){const op=b.dataset.automationOperation;b.hidden=!d||op==='activate'&&!['draft','paused'].includes(d.status)||op==='pause'&&d.status!=='active'||op==='archive'&&d.status==='archived'}
  status('automation-form-status','');controls();filters();el('automation-name').focus();
 }
 async function load(id){const data=await api('automation/definitions');rows=data.definitions;triggers=data.triggers;
 const jobs=el('automation-crm-jobs');jobs.replaceChildren();el('automation-crm-review').hidden=true;el('automation-crm-status').textContent=(data.deliveryEnabled?'Published workflows email opted-in contacts automatically. Review held emails separately.':'CRM email blocked. Check Developer Settings → Email and the approved sender.')+(!data.campaignEnabled?' Campaign delivery disabled.':'')+' '+(data.alerts||0)+' failed jobs require attention.';
 for(const j of data.jobs||[]){const line=marketingNode('div',j.trigger+' · '+j.state+' · '+(j.reason||'')+' · '+new Date(j.due_at).toLocaleString('en-GB'));
  if(j.state==='held'){const b=marketingNode('button','Review email','outline');b.type='button';b.onclick=()=>run(async()=>{const v=await api('automation/crm-job-review?'+new URLSearchParams({id:j.id}));el('automation-crm-review').hidden=false;el('automation-crm-recipient').textContent=v.recipient||'Recipient no longer eligible';el('automation-crm-subject').textContent=v.subject||'';el('automation-crm-body').textContent=v.body||'';el('automation-crm-approve').disabled=!v.eligible||!data.deliveryEnabled||(j.trigger==='marketing.step'&&!data.campaignEnabled);el('automation-crm-approve').onclick=()=>run(async()=>{if(!confirm('Approve this exact email to the shown recipient?'))return;await api('automation/crm-approve',{id:j.id,confirmation:'APPROVE EMAIL'});el('automation-crm-review').hidden=true;await load(current?.id)})});line.append(b)}jobs.append(line)}
 options(el('automation-trigger'),triggers.map(t=>[t.id,t.label]));options(el('automation-template'),[['','Choose a template'],...items.map(t=>[t.id,t.name])]);if(id){const d=rows.find(x=>x.id===id);if(d){if(d.status==='archived')el('automation-filter').value='all';edit(d)}}else filters()}
 el('automation-search').oninput=filters;el('automation-filter').onchange=filters;
 el('automation-select').onchange=()=>{const d=rows.find(x=>x.id===el('automation-select').value);if(d&&allowClose())edit(d);else filters()};
 el('automation-new').onclick=()=>{if(allowClose())edit(null)};
 el('automation-close').onclick=()=>{if(allowClose()){editor.hidden=true;current=null;dirty=false;filters();el('automation-new').focus()}};
 form.oninput=()=>{dirty=true;controls()};
 const run=async fn=>{if(busy)return;busy=true;try{await fn()}catch(e){status('automation-form-status',e.message,true)}finally{busy=false}};
 form.onsubmit=e=>{e.preventDefault();run(async()=>{const d=await api('automation/definitions',{id:current?.id,expectedRevision:current?.revision,name:el('automation-name').value,description:el('automation-description').value,trigger:el('automation-trigger').value,conditionKind:el('automation-condition').value,minAmount:Math.round(Number(el('automation-amount').value)*100),action:el('automation-action').value,templateId:el('automation-template').value,stage:el('automation-stage').value,crmTiming:el('automation-timing').value==='delayed'?'delay':el('automation-timing').value,delaySeconds:el('automation-timing').value!=='immediate'?Number(el('automation-delay').value)*60:0});el('automation-search').value='';el('automation-filter').value='current';await load(d.id);status('automation-form-status','Configuration saved.');await historyView('automation-history')})};
 for(const b of buttons)b.onclick=()=>run(async()=>{
  if(!current)return;const op=b.dataset.automationOperation;if(dirty){status('automation-form-status','Save your configuration before using this action.',true);return}
  if(['activate','pause','archive'].includes(op)&&!confirm(op==='activate'?'Activate this automation? Live delivery remains separately gated.':op==='pause'?'Pause this automation? Previously queued jobs will not resume.':'Archive this automation? Previously queued jobs will not resume.'))return;
  const result=await api('automation/action',{id:current.id,expectedRevision:current.revision,operation:op});
  if(op==='test'){el('automation-preview').hidden=false;el('automation-test-outcome').textContent=(result.conditionMet?'Sample conditions matched.':'Sample conditions did not match.')+' '+(result.delaySeconds?'Delay: '+result.delaySeconds/60+' minutes.':'Immediate.')+' No message sent.';el('automation-test-subject').textContent=result.preview?.subject||(current.action==='review'?'Internal review — no email':'SMS delivery not configured');el('automation-test-body').textContent=result.preview?.body||''}
  else{el('automation-search').value='';el('automation-filter').value=result.status==='archived'?'all':'current';await load(result.id);status('automation-form-status',op==='duplicate'?'Draft copy created.':'Status: '+title(result.status))}
  await Promise.all([historyView('automation-history'),refreshBillingNotices()]);
 });
 await Promise.all([load(),refreshBillingNotices(),historyView('automation-history')]);
 if(typeof location!=='undefined'){
  const target=new URLSearchParams(location.search).get('workflow');
  if(target==='new')edit(null);
  else if(target&&rows.some(r=>r.id===target))edit(rows.find(r=>r.id===target));
 }
}

async function developerPage(){
  const form=el('smtp-form'), verify=el('smtp-verify'), test=el('smtp-test');
  const endpoint='developer/email';
  let saved,replace=false;
  const when=t=>t?new Date(t).toLocaleString('en-GB',{dateStyle:'medium',timeStyle:'short'}):'No recorded time';
  function edit(credentials){
    replace=credentials;
    el('smtp-credentials').hidden=!credentials;
    form.hidden=false;
    el('smtp-actions').hidden=true;
    form.elements.host.readOnly=form.elements.port.readOnly=!credentials;
    form.elements.encryption.disabled=!credentials;
    form.elements.username.required=form.elements.password.required=credentials;
    el('smtp-cancel').hidden=!saved.stored;
  }
  el('smtp-edit').onclick=()=>edit(false);
  el('smtp-replace').onclick=()=>edit(true);
  el('smtp-cancel').onclick=()=>render(saved);
  el('smtp-disconnect').onclick=()=>{
    if(confirm('Remove the saved SMTP connection and stop SMTP sends?'))run({action:'disconnect',confirmation:'DISCONNECT'});
  };
  function render(data){
    for(const name of ['host','port','encryption','senderName','sender','replyTo']){
      if(data[name]!==undefined)form.elements[name].value=data[name];
    }
    for(const name of ['username','password']){
      form.elements[name].value='';
      form.elements[name].placeholder=data.stored?'Stored securely':'';
    }
    saved=data;
    form.hidden=data.stored;
    el('smtp-actions').hidden=!data.stored;
    el('smtp-edit').disabled=el('smtp-replace').disabled=el('smtp-disconnect').disabled=false;
    if(!data.stored){form.reset();edit(true)}
    el('smtp-provider').textContent=data.stored?data.provider+' SMTP':'Add SMTP connection';
    const badge=el('smtp-badge');
    badge.textContent=data.verified?'Connected':!data.stored?'Not configured':/failed/i.test(data.connection)?'Failed':'Unverified';
    badge.classList.toggle('verified',!!data.verified);
    const list=el('smtp-summary');list.replaceChildren();
    const rows=[['Default sender','SMTP'],['Automatic BCC',data.bcc]];
    if(data.stored)rows.push(['Hostname',data.host],['Security',data.port+' · '+data.encryption],
      ['Username',data.loginMask],['Password','••••••••'],['From',data.senderName+' · '+data.sender],
      ['Reply-To',data.replyTo],['Last verified',when(data.verifiedAt)],['Last owner test',when(data.testedAt)]);
    for(const [key,value] of rows){
      const dt=document.createElement('dt'),dd=document.createElement('dd');
      dt.textContent=key;dd.textContent=value;list.append(dt,dd);
    }
    el('smtp-inbox').textContent=data.mailbox?data.mailbox+' · Inbox sync, manual emails and replies':'No account connected';
    status('smtp-route',data.routeWarning||(data.stored?'Reply routing configured.':''));
    status('smtp-connection',data.connection);
    status('smtp-delivery',data.delivery,!data.ready);
    verify.disabled=!data.stored;
    test.disabled=!data.testEnabled;
  }
  async function run(data){
    const fields=[...form.elements,verify,test,el('smtp-edit'),el('smtp-replace'),el('smtp-disconnect')];
    fields.forEach(field=>field.disabled=true);
    status('smtp-status','Working…');
    try{
      const result=await api(endpoint,data);
      render(result);
      status('smtp-status',({disconnect:'SMTP disconnected.',save:'Configuration saved.',verify:'Connection verified.',test:'SMTP accepted the owner test. Check the owner inbox.'})[data.action]);
    }catch(error){
      status('smtp-status',error.message,true);
      if(data.action!=='save')render(await api(endpoint));
    }finally{
      for(const field of form.elements)field.disabled=false;
      form.elements.encryption.disabled=!replace;
    }
  }
  form.onsubmit=event=>{
    event.preventDefault();
    const values=Object.fromEntries(new FormData(form));
    if(saved.stored&&replace&&!confirm('Replace credentials and reset verification?'))return;
    if(!replace){delete values.username;delete values.password}
    run({...values,encryption:form.elements.encryption.value,replace,port:Number(values.port),action:'save'});
  };
  form.oninput=()=>{verify.disabled=test.disabled=true;status('smtp-status','Save changes before testing.')};
  form.elements.encryption.onchange=()=>{form.elements.port.value=form.elements.encryption.value==='TLS'?465:587};
  verify.onclick=()=>run({action:'verify'});
  test.onclick=()=>{
    if(confirm('Send one SMTP test email to the approved owner?'))
      run({action:'test',confirmation:'SEND TEST',requestId:crypto.randomUUID()});
  };
  render(await api(endpoint));
}

function mountWebcare(){
  const panel=el('webcare-history');
  const stamp=t=>t?new Date(t).toLocaleString('en-GB',{timeZone:'Europe/London'}):'—';
  const row=(...values)=>{
    const tr=document.createElement('tr');
    tr.append(...values.map(cell));
    return tr;
  };
  async function refreshCare(){
    if(!panel.open)return;
    try{
      const {enabled,cycles,events}=await api('automation/webcare');
      el('webcare-status').textContent=enabled?'Configured · individual delivery checks apply':'Paused';
      el('webcare-cycles').replaceChildren(...cycles.map(c=>row(c.sub,stamp(c.last_success),stamp(c.due),c.state)));
      el('webcare-events').replaceChildren(...events.map(e=>row(stamp(e.at),e.sub,stamp(e.due),e.result)));
    }catch{el('webcare-status').textContent='Unable to refresh Webcare history.'}
  }
  panel.addEventListener('toggle',refreshCare);
  el('webcare-refresh').addEventListener('click',refreshCare);
}
