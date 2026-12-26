import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { atomic } from './store.mjs';
import { bookingPreferences, rememberPreferences, matchesPreferences, enqueueConfirmed } from './notifications.mjs';

const minute = 60_000;
const dayMs = 86_400_000;
const formatters = new Map();

function formatter(zone) {
  if (!formatters.has(zone)) {
    formatters.set(zone, new Intl.DateTimeFormat('en-GB', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }));
  }
  return formatters.get(zone);
}

function partsAt(ms, zone) {
  return Object.fromEntries(formatter(zone).formatToParts(ms).map(({ type, value }) => [type, value]));
}

export function localDate(ms, zone) {
  const p = partsAt(ms, zone);
  return [p.year, p.month, p.day].join('-');
}

function dayStart(day) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) {
    throw new BookingError(400, 'Choose a valid date.');
  }
  return time;
}

function offsetDay(day, count) {
  return new Date(dayStart(day) + count * dayMs).toISOString().slice(0, 10);
}

function atLocalTime(day, mins, zone) {
  const target = dayStart(day) + mins * minute;
  let candidate = target;
  for (let i = 0; i < 4; i++) {
    const p = partsAt(candidate, zone);
    const displayed = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
    if (displayed === target) return candidate;
    candidate += target - displayed;
  }
  return null;
}

function clockMins(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new BookingError(400, 'Use valid opening and closing times.');
  }
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export class BookingError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function scheduleFromInput(input, current) {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 100) throw new BookingError(400, 'Enter an appointment name up to 100 characters.');
  let timezone;
  try { timezone = formatter(input.timezone).resolvedOptions().timeZone; }
  catch { throw new BookingError(400, 'Enter a valid time zone, such as Europe/London.'); }
  if (!input.timezone || typeof input.timezone !== 'string') throw new BookingError(400, 'Enter a time zone.');
  if (!Array.isArray(input.days) || !input.days.length || input.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw new BookingError(400, 'Select at least one working day.');
  }
  const limits = { duration:[5,180], interval:[5,180], notice:[0,10080], before:[0,180], after:[0,180], horizon:[1,90] };
  const times = Object.fromEntries(Object.entries(limits).map(([key, [min,max]]) => {
    const val = input[key];
    if (!Number.isInteger(val) || val < min || val > max) throw new BookingError(400, `Check the ${key} setting.`);
    return [key, val];
  }));
  if (clockMins(input.end) - clockMins(input.start) < times.duration) {
    throw new BookingError(400, 'Working hours must allow at least one appointment.');
  }
  return { ...current, ...times, title, timezone, start: input.start, end: input.end, days: [...new Set(input.days)], enabled: input.enabled === true };
}

// Service overrides use local wall times. Reject incomplete maps so no day
// silently inherits wider opening hours. Date-specific closures win.
export function serviceHours(schedule,weekly,exceptions={}){
  function validate(value){
    if(!Array.isArray(value))throw new BookingError(400,'Invalid calendar windows.');
    let previous=-1;
    return value.map(window=>{
      const start=clockMins(window?.start),end=clockMins(window?.end);
      if(start<previous||end-start<schedule.duration)throw new BookingError(400,'Invalid calendar windows.');
      previous=end;
      return {start:window.start,end:window.end};
    });
  }
  if(weekly===undefined)weekly=Object.fromEntries(schedule.days.map(day=>[day,[{start:schedule.start,end:schedule.end}]]));
  const plain=o=>o&&typeof o==='object'&&!Array.isArray(o);
  if(!plain(weekly)||!plain(exceptions)||Object.keys(weekly).some(k=>!schedule.days.includes(Number(k))||!/^[0-6]$/.test(k)))throw new BookingError(400,'Invalid calendar days.');
  const windows=Object.fromEntries(schedule.days.map(d=>[d,validate(weekly[d])]));
  const dates=Object.fromEntries(Object.entries(exceptions).map(([d,v])=>{dayStart(d);return [d,validate(v)]}));
  return {...schedule,windows,dates};
}

function candidates(day, schedule, now) {
  const date = dayStart(day);
  const today = localDate(now, schedule.timezone);
  if (day < today || day > offsetDay(today, schedule.horizon - 1)) return [];
  const output = [];
  const weekday=new Date(date).getUTCDay();
  const windows=schedule.dates?.[day]??schedule.windows?.[weekday]??(schedule.days.includes(weekday)?[schedule]:[]);
  for (const window of windows) for (let mins = clockMins(window.start); mins + schedule.duration <= clockMins(window.end); mins += schedule.interval) {
    const start = atLocalTime(day, mins, schedule.timezone);
    const end = atLocalTime(day, mins + schedule.duration, schedule.timezone);
    if (start === null || end !== start + schedule.duration * minute || start <= now || start < now + schedule.notice * minute) continue;
    output.push({ start, end, from: start - schedule.before * minute, until: end + schedule.after * minute });
  }
  return output;
}

const overlaps = (a, b, c, d) => a < d && b > c;

function localBlocks(db, from, until) {
  return db.prepare("SELECT blocked_from AS start, blocked_until AS end FROM bookings WHERE state <> 'released' AND blocked_from < ? AND blocked_until > ?")
    .all(until, from);
}

export function bookingDays(schedule, now = Date.now()) {
  const today = localDate(now, schedule.timezone);
  return Array.from({ length:schedule.horizon }, (_, index) => {
    const date = offsetDay(today, index);
    return { date, working: candidates(date, schedule, now).length > 0 };
  });
}

export function bookingService(db, google, { demo = false, clock = Date.now, managementKey, origin } = {}) {
  // Keep both slots unavailable while a provider write has an unknown outcome.
  db.exec('CREATE TABLE IF NOT EXISTS booking_services(booking_id TEXT PRIMARY KEY REFERENCES bookings(id),service TEXT NOT NULL)');
  const serviceOf=id=>db.prepare('SELECT service FROM booking_services WHERE booking_id=?').get(id)?.service||'';
  const matchesService=(id,schedule)=>serviceOf(id)===(schedule.service||'') || (schedule.oldDefault===true&&schedule.service==='website-consultation'&&!serviceOf(id));
  const hold = db.prepare('SELECT * FROM booking_changes WHERE booking_id=?');
  const held = (from, until) => db.prepare(
    'SELECT 1 FROM booking_changes WHERE hold_from < ? AND hold_until > ?').get(until, from);
  const sign = id => createHmac('sha256',managementKey).update('manage-v1:'+id).digest('hex');
  const link = id => origin + '/book' + (serviceOf(id)?'/'+encodeURIComponent(serviceOf(id)):'') + '?edit=1#manage=' + id + '.' + sign(id);
  const matches = (event,row) => event?.status === 'confirmed' &&
    event.extendedProperties?.private?.fennCrmBookingId === row.id &&
    Date.parse(event.start?.dateTime) === row.starts && Date.parse(event.end?.dateTime) === row.ends;
  const ready = (event,row) => matches(event,row) && /^https:\/\/meet\.google\.com\/[a-z-]+$/.test(event.hangoutLink);
  const pending = () => new BookingError(503,'Calendar confirmation pending. Retry the same request or contact the organiser.');
  // Reservations and in-flight moves hold capacity. Count an appointment
  // once per local day even when a move stays within that day.
  function full(day,schedule,exclude=''){
    if(!schedule.dailyLimit)return false;
    const first=dayStart(day)-dayMs;
    const last=first+3*dayMs;
    const rows=db.prepare(`SELECT b.starts,m.starts AS moving FROM bookings b
      LEFT JOIN booking_services s ON b.id=s.booking_id
      LEFT JOIN booking_changes m ON b.id=m.booking_id
      WHERE b.state<>'released' AND b.id<>? AND COALESCE(s.service,'website-consultation')=?
      AND (b.starts BETWEEN ? AND ? OR m.starts BETWEEN ? AND ?)`)
      .all(exclude,schedule.service,first,last,first,last);
    return rows.filter(r=>[r.starts,r.moving].some(ms=>ms!=null&&localDate(ms,schedule.timezone)===day)).length>=schedule.dailyLimit;
  }
  async function availability(day, schedule, connection) {
    const options = candidates(day, schedule, clock());
    if (!options.length) return [];
    const from = options[0].from;
    const until = options.at(-1).until;
    const external = demo ? [] : await google.busy(connection, from, until);
    if (!demo) await reconcile(from, until);
    if(full(day,schedule))return [];
    const local = localBlocks(db, from, until);
    return options.filter((option) =>
      !external.some((block) => overlaps(option.from, option.until, block.start, block.end))
      && !held(option.from, option.until) && !local.some((block) => overlaps(option.from, option.until, block.start, block.end)))
      .map((option) => ({ start: new Date(option.start).toISOString(), end: new Date(option.end).toISOString() }));
  }

  const get = db.prepare('SELECT * FROM bookings WHERE id = ?');
  const release = db.prepare("UPDATE bookings SET state='released' WHERE id=? AND state='pending'");
  const eventId = (id) => createHash('sha256').update('fenn-booking:' + id).digest('hex');
  const result = (row) => ({ id: row.id, start: new Date(row.starts).toISOString(), end: new Date(row.ends).toISOString(), state: row.state, demo, ...(managementKey ? {manage:link(row.id)} : {}) });

  function finish(id) {
    return atomic(db, () => {
      const current = get.get(id);
      if (current.state === 'confirmed') return result(current);
      const matches = db.prepare('SELECT id FROM contacts WHERE email=? LIMIT 2').all(current.email);
      let contact = matches.length === 1 ? matches[0].id : null;
      if (matches.length === 0) {
        contact = id;
        db.prepare("INSERT INTO contacts VALUES (?,NULL,?,?,'','[]',NULL)").run(contact, current.name, current.email);
        const prefs=db.prepare('SELECT phone FROM booking_notification_preferences WHERE booking_id=?').get(id);
        if (prefs?.phone) db.prepare('UPDATE contacts SET phone=? WHERE id=?').run(prefs.phone,contact);
      }
      db.prepare("UPDATE bookings SET contact_id=?,state='confirmed' WHERE id=?").run(contact, id);
      const confirmed = get.get(id);
      enqueueConfirmed(db,confirmed,clock());
      return result(confirmed);
    });
  }

  async function reconcile(from, until) {
    const stale = db.prepare(
      "SELECT * FROM bookings WHERE state='pending' AND created_at<? AND blocked_from<? AND blocked_until>? LIMIT 5"
    ).all(clock() - 120_000, until, from);
    for (const row of stale) {
      const prior = await google.getEvent(row.calendar, eventId(row.id));
      if (managementKey ? ready(prior,row) : prior?.extendedProperties?.private?.fennCrmBookingId === row.id && prior.status !== 'cancelled') finish(row.id);
      else if (!prior || prior.status === 'cancelled') release.run(row.id);
    }
  }

  async function book(input, schedule, connection) {
    const id = input.id;
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    const notes = typeof input.notes === 'string' ? input.notes.trim() : '';
    let prefs;
    try { prefs = bookingPreferences(input); } catch (error) { throw new BookingError(400,error.message); }
    const starts = typeof input.start === 'string' ? Date.parse(input.start) : NaN;
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
      !name || name.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      notes.length > 500 || !Number.isFinite(starts)) {
      throw new BookingError(400, 'Check your name, email, and appointment time.');
    }

    const { row, fresh } = atomic(db, () => {
      const existing = get.get(id);
      if (existing) {
        if (!matchesService(id,schedule) || existing.email !== email || existing.starts !== starts || existing.name !== name || existing.notes !== notes || !matchesPreferences(db,id,prefs)) {
          throw new BookingError(409, 'Start a new booking to change those details.');
        }
        if (existing.state === 'released') throw new BookingError(409, 'That time is no longer available. Choose another.');
        return { row: existing, fresh: false };
      }
      const slot = candidates(localDate(starts, schedule.timezone), schedule, clock()).find((item) => item.start === starts);
      if (!slot || full(localDate(starts,schedule.timezone),schedule) || held(slot.from, slot.until) || localBlocks(db, slot.from, slot.until).length) throw new BookingError(409, 'That time is no longer available. Choose another.');
      db.prepare("INSERT INTO bookings VALUES (?,NULL,?,?,?,?,?,?,?,'pending',?,?)")
        .run(id, name, email, notes, slot.start, slot.end, slot.from, slot.until, demo ? 'demo' : connection.target, clock());
      if(schedule.service)db.prepare('INSERT INTO booking_services VALUES(?,?)').run(id,schedule.service);
      rememberPreferences(db,id,prefs);
      return { row: get.get(id), fresh: true };
    });
    if (row.state === 'confirmed' || demo) return row.state === 'confirmed' ? result(row) : finish(id);

    const googleId = eventId(id);
    if (!fresh) {
      const prior = await google.getEvent(row.calendar, googleId);
      if (managementKey ? ready(prior,row) : prior?.extendedProperties?.private?.fennCrmBookingId === id && prior.status !== 'cancelled') return finish(id);
      if (clock() - row.created_at < 120_000 || (prior && prior.status !== 'cancelled')) {
        throw new BookingError(503, 'We’re checking this appointment. Retry the same booking in a moment.');
      }
      release.run(id);
      throw new BookingError(409, 'The appointment could not be confirmed. Choose an available time.');
    }

    let busy;
    try { busy = await google.busy(connection, row.blocked_from, row.blocked_until); }
    catch (error) { release.run(id); throw error; }
    if (busy.some((block) => overlaps(row.blocked_from, row.blocked_until, block.start, block.end))) {
      release.run(id);
      throw new BookingError(409, 'That time has just become busy. Choose another.');
    }
    const created = await google.insertEvent(row.calendar, {
      ...(managementKey ? {conferenceData:{createRequest:{
        requestId:googleId, conferenceSolutionKey:{type:'hangoutsMeet'}
      }}} : {}),
      id: googleId, summary: schedule.title,
      description: ['Booked by ' + row.name, row.notes, managementKey && 'Manage appointment: ' + link(id)].filter(Boolean).join('\n\n'),
      start: { dateTime: new Date(row.starts).toISOString(), timeZone: schedule.timezone },
      end: { dateTime: new Date(row.ends).toISOString(), timeZone: schedule.timezone },
      attendees: [{ email: row.email, displayName: row.name }],
      extendedProperties: { private: { fennCrmBookingId: row.id } },
    });
    if (managementKey && !ready(created,row)) throw pending();
    return finish(id);
  }

  const active = new Set();
  async function manage(input,schedule,connection) {
    if (typeof input?.token !== 'string') throw new BookingError(403,'Invalid appointment link.');
    if (active.has(input.token)) throw pending();
    active.add(input.token);
    try { return await applyChange(input,schedule,connection); }
    finally { active.delete(input.token); }
  }

  async function applyChange(input,schedule,connection) {
    const parts = /^([a-f0-9-]{36})\.([a-f0-9]{64})$/.exec(String(input.token));
    const denied = () => new BookingError(403,'This appointment link is invalid or expired.');
    if (!managementKey || !parts || !timingSafeEqual(Buffer.from(parts[2]),Buffer.from(sign(parts[1])))) throw denied();
    const id = parts[1], row = get.get(id);
    if (!row || !matchesService(id,schedule) || row.state !== 'confirmed' || row.starts <= clock() || demo !== (row.calendar === 'demo')) throw denied();
    if (input.action === 'view') {
      const change = hold.get(id);
      return {...result(row), retry:change ? {action:change.starts===null?'cancel':'move',
        start:change.starts===null?null:new Date(change.starts).toISOString()} : null};
    }
    if (!['cancel','move'].includes(input.action) || input.original !== row.starts) throw new BookingError(409,'Refresh the appointment first.');
    const move = input.action === 'move';
    const start = move ? Date.parse(input.start) : null;
    if (move && !Number.isFinite(start)) throw new BookingError(400,'Choose a new time.');
    const conflict = () => new BookingError(409,'That time is unavailable or an update is pending.');
    const change = atomic(db,()=>{
      const prior = hold.get(id);
      if (prior) {
        if (prior.original !== row.starts || prior.starts !== start) throw conflict();
        return prior;
      }
      if (db.prepare("SELECT 1 FROM notification_jobs WHERE booking_id=? AND state='sending'").get(id)) throw conflict();
      const slot = move ? candidates(localDate(start,schedule.timezone),schedule,clock()).find(x=>x.start===start) : null;
      if (move && (!schedule.enabled || !slot || full(localDate(start,schedule.timezone),schedule,id) || held(slot.from,slot.until) || localBlocks(db,slot.from,slot.until).length)) throw conflict();
      db.prepare('INSERT INTO booking_changes VALUES(?,?,?,?,?,?)').run(id,row.starts,start,slot?.end??null,slot?.from??null,slot?.until??null);
      return hold.get(id);
    });
    const remove = db.prepare('DELETE FROM booking_changes WHERE booking_id=? AND original=? AND starts IS ?');
    if (!demo) {
      const key = eventId(id);
      let event = await google.getEvent(row.calendar,key);
      if (!event) throw pending();
      if (matches(event,row)) {
        if (move) {
          if (connection?.target !== row.calendar || !ready(event,row)) throw pending();
          const busy = await google.busy(connection,change.hold_from,change.hold_until);
          if (busy.some(x=>overlaps(change.hold_from,change.hold_until,x.start,x.end))) {
            remove.run(id,row.starts,start);
            throw conflict();
          }
        }
        event = await google.changeEvent(row.calendar,key,event.etag,move ? {
          start:{dateTime:new Date(start).toISOString(),timeZone:schedule.timezone},
          end:{dateTime:new Date(change.ends).toISOString(),timeZone:schedule.timezone}
        } : null);
      }
      if (move ? !ready(event,{...row,...change}) : event && event.status !== 'cancelled') throw pending();
    }
    return atomic(db,()=>{
      if (!remove.run(id,row.starts,start).changes) throw conflict();
      db.prepare("UPDATE notification_jobs SET state='cancelled' WHERE booking_id=? AND state='pending'").run(id);
      if (move) {
        db.prepare('UPDATE bookings SET starts=?,ends=?,blocked_from=?,blocked_until=? WHERE id=?')
          .run(start,change.ends,change.hold_from,change.hold_until,id);
        enqueueConfirmed(db,get.get(id),clock());
      } else db.prepare("UPDATE bookings SET state='released' WHERE id=?").run(id);
      db.prepare('INSERT INTO activity_events VALUES(?,?,?,?)').run(randomUUID(),id,move?'booking-rescheduled':'booking-cancelled',clock());
      return result(get.get(id));
    });
  }
  return { availability, book, manage };
}
