import { saveSetting } from './store.mjs';
import { googleOAuth } from './google-oauth.mjs';
import { BookingError } from './calendar.mjs';

const calendarApi = 'https://www.googleapis.com/calendar/v3';
const scopes = [
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events.freebusy',
  'https://www.googleapis.com/auth/calendar.events',
];

export function googleCalendar(db, credentials, secret) {
  const { configured, connected, startAuthorization, finishAuthorization, accessToken } = googleOAuth(db, credentials, secret, {
    scopes, tokenSetting:'googleTokens', label:'Google Calendar',
    onConnect:() => saveSetting(db, 'googleCalendars', null),
  });
  const unavailable = () => new BookingError(503, 'Calendar availability could not be verified. Please try again shortly.');

  async function request(path, { method = 'GET', body, allow = [] } = {}) {
    const run = (access) => fetch(calendarApi + path, {
      method, headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12_000),
    }).catch(() => { throw unavailable(); });
    let response = await run(await accessToken());
    if (response.status === 401) response = await run(await accessToken(true));
    if (allow.includes(response.status)) return { status: response.status, data: null };
    if (!response.ok) throw unavailable();
    return { status: response.status, data: await response.json() };
  }

  async function list() {
    let cursor;
    const items = [];
    do {
      const query = new URLSearchParams({ maxResults: '250' });
      if (cursor) query.set('pageToken', cursor);
      const { data } = await request('/users/me/calendarList?' + query);
      items.push(...(data.items ?? []).map(({ id, summary, primary, accessRole }) =>
        ({ id, summary, primary: Boolean(primary), writable: ['owner', 'writer'].includes(accessRole) })));
      cursor = data.nextPageToken;
    } while (cursor);
    return items;
  }

  async function busy(connection, from, until) {
    const ids = [...new Set([connection.target, ...connection.conflicts])];
    const { data } = await request('/freeBusy', {
      method: 'POST',
      body: { timeMin: new Date(from).toISOString(), timeMax: new Date(until).toISOString(), items: ids.map((id) => ({ id })) },
    });
    return ids.flatMap((id) => {
      const entry = data.calendars?.[id];
      if (!entry || entry.errors?.length || !Array.isArray(entry.busy)) throw unavailable();
      return entry.busy.map((item) => {
        const start = Date.parse(item.start), end = Date.parse(item.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw unavailable();
        return { start, end };
      });
    });
  }

  function eventPath(calendar) { return '/calendars/' + encodeURIComponent(calendar) + '/events'; }
  async function getEvent(calendar, id) {
    const { data } = await request(eventPath(calendar) + '/' + encodeURIComponent(id), { allow: [404, 410] });
    return data;
  }
  async function insertEvent(calendar, event) {
    const response = await request(eventPath(calendar) + '?sendUpdates=all', { method: 'POST', body: event, allow:[409] });
    if (response.status !== 409) return response.data;
    const prior = await getEvent(calendar, event.id);
    if (prior?.extendedProperties?.private?.fennCrmBookingId !== event.extendedProperties.private.fennCrmBookingId || prior.status === 'cancelled') {
      throw unavailable();
    }
    return prior;
  }

  return { configured, connected,
    startAuthorization, finishAuthorization, list, busy, getEvent, insertEvent };
}
