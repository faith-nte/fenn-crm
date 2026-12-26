import { BookingError, scheduleFromInput, serviceHours } from './calendar.mjs';

// Historical provider IDs stay outside source control. A route is opt-in and
// must have a reviewed calendar assignment, conflict set and availability.
export const services = new Map([
  ['clinician-website-fit-call', ['Clinician Website Fit Call', 30, 'personal']],
  ['website-consultation', ['30 Mins Website Consultation', 30, 'personal']],
  ['mortgage-broker-crm', ['Mortgage Broker CRM Build Call', 30, 'personal']],
  ['local-seo-review', ['Local SEO Review', 30, 'round-robin']],
  ['never-miss-a-call', ['Never Miss Any Call Again', 30, 'personal']],
  ['demo', ['Demo Call', 20, 'event']],
  ['local-seo', ['Local SEO', 30, 'round-robin']],
]);

export const bookingAliases = new Map([
  ['5-mile-takeover', 'local-seo'],
  ['5-mile-takeoverp34x4e', 'local-seo-review'],
  ['mortgage-broker-crm-build-call', 'mortgage-broker-crm'],
  ['zero-missed-calls', 'never-miss-a-call'],
  ['lead-gen-demo-29b516cc-5963-42e7-a170-607842d9d791-b6c0d4c3-8891-4165-8155-f9379bf9e8fa', 'demo'],
]);

// Blank provider date ranges require an explicit local horizon.
const buffered = { interval: 30, notice: 0, before: 15, after: 15 };
const limited = { ...buffered, notice: 60, horizon: 60, dailyLimit: 5 };
export const sourceRules = new Map([
  ['clinician-website-fit-call', buffered],
  ['mortgage-broker-crm', buffered],
  ['website-consultation', limited],
  ['never-miss-a-call', limited],
  ['local-seo', { interval: 60, notice: 1440, before: 0, after: 0 }],
  ['local-seo-review', { interval: 30, notice: 4320, before: 0, after: 0, horizon: 6 }],
  ['demo', { interval: 30, notice: 1440, before: 0, after: 10, horizon: 30 }],
]);

function sourceSchedule(name, p) {
  const event = name === 'demo';
  const days = event ? [1, 2, 3, 4] : [0, 3, 4];
  const start = event ? '10:00' : '06:00',
    end = event ? '16:00' : '23:00';
  const weekly = Object.fromEntries(
    days.map((d) => [d, d === 0 ? [{ start: '14:00', end: '18:00' }] : [{ start, end }]]),
  );
  return {
    schedule: {
      timezone: 'Europe/London',
      days,
      start,
      end,
      horizon: p.schedule?.horizon,
      ...sourceRules.get(name),
      enabled: p.schedule?.enabled === true,
    },
    weekly,
  };
}

export function serviceBooking(name, base, connection, profiles, demo = false) {
  name = bookingAliases.get(name) ?? name;
  const oldDefault=!name;
  if (
    !name &&
    profiles['website-consultation']?.replaceDefault === true &&
    profiles['website-consultation'].approved === true &&
    !demo
  )
    name = 'website-consultation';
  if (!name) return { schedule: base, connection };
  const spec = services.get(name);
  if (!spec) throw new BookingError(404, 'Unknown appointment type.');
  const [title, duration, type] = spec;
  const p = Object.hasOwn(profiles, name) ? profiles[name] : null;
  const held = {
    schedule: { ...base, title, duration, service: name, enabled: false },
    connection: null,
  };
  if (!demo && (!base.enabled || !p?.approved || p.approved !== true || p.type !== type)) return held;
  // Single organiser only. Never quietly collapse a rotating team or group
  // event into personal appointments.
  if (!demo && type !== 'personal' && p.confirmedSingleOrganiser !== true) return held;
  const target = demo ? 'demo' : p.target,
    conflicts = demo ? [] : p.conflicts;
  if (
    !demo &&
    (typeof target !== 'string' ||
      !target.trim() ||
      !Array.isArray(conflicts) ||
      !conflicts.includes(target) ||
      conflicts.some((v) => typeof v !== 'string' || !v.trim()))
  )
    return held;
  const plan = !demo && p.useSourceRules === true ? sourceSchedule(name, p) : p;
  const schedule = scheduleFromInput(
    { ...(demo ? base : plan.schedule), title, duration, enabled: demo || p.schedule?.enabled === true },
    base,
  );
  const hours = demo ? schedule : serviceHours(schedule, plan.weekly, p.exceptions);
  const dailyLimit = demo ? undefined : plan.schedule?.dailyLimit;
  if (dailyLimit !== undefined && (!Number.isInteger(dailyLimit) || dailyLimit < 1)) return held;
  return { schedule: { ...hours, dailyLimit, service: name, oldDefault }, connection: { target, conflicts } };
}
