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

export const bookingAliases=new Map([['5-mile-takeover','local-seo']]);

export function serviceBooking(name, base, connection, profiles, demo = false) {
  name=bookingAliases.get(name)??name;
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
  const schedule = scheduleFromInput(
    { ...(demo ? base : p.schedule), title, duration, enabled: demo || p.schedule?.enabled === true },
    base,
  );
  const hours=demo?schedule:serviceHours(schedule,p.weekly,p.exceptions);
  return { schedule: { ...hours, service: name }, connection: { target, conflicts } };
}
