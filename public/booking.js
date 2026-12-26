const el = (name) => document.getElementById(name);
const calendar = { config:null, date:null, selection:null, attempt:null, request:null };
const dates = el('dates');
const slots = el('slots');
const form = el('booking-form');
const dateFormat = new Intl.DateTimeFormat('en-GB',{ timeZone:'UTC', month:'long', year:'numeric' });
const weekday = new Intl.DateTimeFormat('en-GB',{ timeZone:'UTC', weekday:'short' });
const fullDate = new Intl.DateTimeFormat('en-GB',{ timeZone:'UTC', weekday:'long', day:'numeric', month:'long', year:'numeric' });
const dateValue = (day) => new Date(day + 'T12:00:00Z');
const timeLabel = (iso) => new Intl.DateTimeFormat('en-GB',{ timeZone:calendar.config.timeZone, hour:'2-digit', minute:'2-digit' }).format(new Date(iso));
const selectionLabel = () => `${fullDate.format(dateValue(calendar.date))} · ${timeLabel(calendar.selection.start)} (${calendar.config.timeZone.replaceAll('_',' ')})`;

const token = new URLSearchParams(location.hash.slice(1)).get('manage');
let original;
const manage = (action,start) => receive('/api/bookings/manage', {
  method:'POST',headers:{'Content-Type':'application/json'},
  body:JSON.stringify({token,action,start,original})
});
async function change(action,start) {
  if (!original || !confirm(action === 'move' ? 'Move your appointment to ' + selectionLabel() + '?' : 'Cancel this appointment?')) return;
  try {
    const result = await manage(action,start);
    el('picker').hidden = true;
    el('confirmation').hidden = false;
    el('confirmation-heading').textContent = action === 'move' ? 'Appointment moved' : 'Appointment cancelled';
    el('confirmation-time').textContent = action === 'move' ? selectionLabel() : '';
    el('confirmation-note').textContent = result.demo ? 'Local test only.' : 'Your calendar event has been updated.';
    el('confirmation-heading').focus();
  } catch (error) { el('picker-status').textContent = error.message; }
}

async function receive(url, settings) {
  const path=location.pathname.split('/').at(-1);
  const endpoint=new URL(url,location.origin);
  if(path&&path!=='book'&&path!=='freedom-15-website'){
    endpoint.searchParams.set('service',path);
    document.querySelector('.intro-description').textContent='Choose a time and share what you would like to discuss.';
  }
  const response = await fetch(endpoint, settings);
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status:response.status });
  return data;
}

function scrollState() {
  el('previous').disabled = dates.scrollLeft <= 2;
  el('next').disabled = dates.scrollLeft + dates.clientWidth >= dates.scrollWidth - 2;
  const first = [...dates.children].find((button) => button.offsetLeft + button.offsetWidth > dates.scrollLeft + 3);
  if (first) el('month').textContent = dateFormat.format(dateValue(first.dataset.date));
}

async function pickDate(day) {
  calendar.request?.abort();
  const request = new AbortController();
  calendar.request = request;
  calendar.date = day;
  calendar.selection = null;
  calendar.attempt = null;
  for (const button of dates.children) button.setAttribute('aria-pressed', String(button.dataset.date === day));
  el('time-heading').textContent = fullDate.format(dateValue(day));
  slots.replaceChildren();
  el('picker-status').textContent = 'Checking availability…';
  try {
    const times = await receive('/api/availability?date=' + encodeURIComponent(day), { signal:request.signal });
    if (calendar.request !== request) return;
    el('picker-status').textContent = times.length ? '' : 'No times available. Choose another date.';
    for (const time of times) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'outline time';
      button.textContent = timeLabel(time.start);
      button.onclick = () => {
        calendar.selection = time;
        if (token) return change('move',time.start);
        el('selected').textContent = selectionLabel();
        el('picker').hidden = true;
        el('details').hidden = false;
        el('booking-error').textContent = '';
        el('details-heading').focus();
      };
      slots.append(button);
    }
  } catch (error) {
    if (error.name !== 'AbortError' && calendar.request === request) el('picker-status').textContent = error.message;
  }
}

function backToPicker() {
  el('details').hidden = true;
  el('picker').hidden = false;
  const button = [...dates.children].find((item) => item.dataset.date === calendar.date);
  button?.focus();
}

el('back').onclick = backToPicker;
dates.addEventListener('scroll', scrollState, { passive:true });
window.addEventListener('resize', scrollState);
for (const [id,direction] of [['previous',-1], ['next',1]]) {
  el(id).onclick = () => dates.scrollBy({ left:direction * Math.max(168, dates.clientWidth - 66),
    behavior:matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!calendar.selection) return;
  const button = form.querySelector('button[type="submit"]');
  const payload = { ...Object.fromEntries(new FormData(form)), start:calendar.selection.start };
  const fingerprint = JSON.stringify(payload);
  if (calendar.attempt?.fingerprint !== fingerprint) calendar.attempt = { id:crypto.randomUUID(), fingerprint };
  button.disabled = true;
  button.textContent = 'Confirming…';
  el('booking-error').textContent = '';
  try {
    const result = await receive('/api/bookings', { method:'POST', headers:{ 'Content-Type':'application/json' },
      body:JSON.stringify({ ...payload, id:calendar.attempt.id }) });
    el('details').hidden = true;
    el('confirmation').hidden = false;
    el('confirmation-time').textContent = selectionLabel();
    el('confirmation-note').textContent = result.demo ? 'This was a local test appointment.' : 'Look out for the Google Calendar invitation in your email.';
    if (result.manage) {
      const link = document.createElement('a');
      link.href = result.manage;
      link.textContent = 'Change or cancel this appointment';
      el('confirmation').append(link);
    }
    el('confirmation-heading').focus();
  } catch (error) {
    if (error.status === 409) {
      backToPicker();
      await pickDate(calendar.date);
      el('picker-status').textContent = error.message;
    } else {
      el('booking-error').textContent = error.message;
    }
  } finally {
    button.disabled = false;
    button.textContent = 'Confirm appointment';
  }
});

try {
  calendar.config = await receive('/api/booking');
  const info = calendar.config;
  el('event-title').textContent = info.title;
  el('duration').textContent = info.duration + ' minutes';
  el('timezone').textContent = 'Times shown in ' + info.timeZone.replaceAll('_',' ');
  if (token) {
    const booking = await manage('view');
    original = Date.parse(booking.start);
    el('booking-heading').textContent = 'Current appointment · ' +
      new Date(original).toLocaleString('en-GB',{timeZone:info.timeZone,dateStyle:'long',timeStyle:'short'});
    const cancel = document.createElement('button');
    cancel.className = 'outline';
    cancel.textContent = 'Cancel appointment';
    cancel.onclick = () => change('cancel');
    if (booking.retry) {
      const {action,start} = booking.retry;
      if (start) {
        calendar.selection = {start};
        calendar.date = new Intl.DateTimeFormat('sv-SE',{timeZone:info.timeZone}).format(new Date(start));
      }
      cancel.textContent = start ? 'Retry move to ' + selectionLabel() : 'Retry cancellation';
      cancel.onclick = () => change(action,start);
      el('picker-status').textContent = 'Update pending. Retry or contact the organiser.';
      info.ready = false;
    }
    el('controls').before(cancel);
    const move = document.createElement('h3');
    move.textContent = 'Choose a new time to reschedule';
    el('controls').prepend(move);
  }
  if (!info.ready) {
    if (!token) el('picker-status').textContent = 'Online booking is currently unavailable.';
  } else {
    el('controls').hidden = false;
    for (const day of info.days) {
      const when = dateValue(day.date);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'date-option';
      button.dataset.date = day.date;
      button.disabled = !day.working;
      button.setAttribute('aria-label', fullDate.format(when));
      button.setAttribute('aria-pressed','false');
      const label = document.createElement('span');
      label.textContent = weekday.format(when);
      const number = document.createElement('strong');
      number.textContent = when.getUTCDate();
      button.append(label, number);
      button.onclick = () => pickDate(day.date);
      dates.append(button);
    }
    scrollState();
    const first = info.days.find((day) => day.working);
    if (first) await pickDate(first.date);
    else el('picker-status').textContent = 'No working dates are currently available.';
  }
} catch (error) {
  el('picker-status').textContent = error.message;
}
