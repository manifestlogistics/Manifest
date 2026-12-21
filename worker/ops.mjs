// Port free time (demurrage) maths and the morning briefing text. Shared by the worker and the tests.
const DAY = 864e5;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Date and time in a timezone: { date: 'YYYY-MM-DD', hour, minute } */
export function localParts(ms, tz = 'UTC') {
  let f;
  try { f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  catch (e) { f = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { date: `${o.year}-${o.month}-${o.day}`, hour: +o.hour % 24, minute: +o.minute };
}

/** The moment (UTC ms) that a calendar date starts in a timezone. */
export function zonedStart(dateStr, tz = 'UTC') {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 3; i++) { // settle on the offset at that moment
    const p = localParts(guess, tz), want = Date.UTC(y, m - 1, d), got = Date.UTC(+p.date.slice(0, 4), +p.date.slice(5, 7) - 1, +p.date.slice(8, 10), p.hour, p.minute);
    guess += want - got; if (want === got) break;
  }
  return guess;
}

export const addDays = (dateStr, n) => new Date(Date.parse(dateStr + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
const nice = d => { const [y, m, dd] = d.split('-').map(Number); return `${MON[m - 1]} ${dd}`; };

/** Free days left and when demurrage starts. Returns null when there is no port arrival date. */
export function demurrage({ portArrival, freeDays, lastFreeDay }, now, tz = 'UTC', def = 5) {
  const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  const dflt = Number.isFinite(+def) && def !== '' && def != null ? Math.min(60, Math.max(0, Math.round(+def))) : 5; let free = dflt, startDate;
  if (ok(lastFreeDay)) { startDate = addDays(lastFreeDay, 1); free = ok(portArrival) ? Math.round((Date.parse(startDate) - Date.parse(portArrival)) / DAY) : 0; }
  else if (ok(portArrival)) { free = Math.min(60, Math.max(0, Number.isFinite(+freeDays) && freeDays !== '' && freeDays != null ? Math.round(+freeDays) : dflt)); startDate = addDays(portArrival, free); }
  else return null;
  const startMs = zonedStart(startDate, tz), left = startMs - now, days = Math.ceil(left / DAY);
  const confirmed = ok(lastFreeDay), own = !confirmed && Number.isFinite(+freeDays) && freeDays !== '' && freeDays != null;
  const math = confirmed ? `Last free day ${nice(lastFreeDay)} (confirmed), so demurrage starts ${nice(startDate)}` : `Arrived ${nice(portArrival)} + ${free} free day${free === 1 ? '' : 's'} (${own ? 'set on this shipment' : 'your default'}) = demurrage starts ${nice(startDate)}. Estimate: confirm the real last free day with the shipping line`;
  return { free, startDate, startMs, confirmed, math, startsText: nice(startDate), hoursLeft: left / 36e5, daysLeft: days, state: left <= 0 ? 'late' : left <= 2 * DAY ? 'soon' : 'ok',
    label: left <= 0 ? `Demurrage running since ${nice(startDate)}` : `${days} Free Day${days === 1 ? '' : 's'} Left \u2022 Demurrage starts ${nice(startDate)}` };
}

/** The morning briefing, as email text and as the four numbers for the WhatsApp template. */
export function briefingText({ biz, active, attention, demurrageList, delivered, site }) {
  const lines = [`Good morning${biz ? ', ' + biz : ''}. Here is your Manifest briefing.`, '',
    `Active shipments: ${active}`, `Need your attention: ${attention.length}`, `Containers near demurrage: ${demurrageList.length}`, `Delivered in the last 24 hours: ${delivered}`];
  if (attention.length) lines.push('', 'Needs attention:', ...attention.slice(0, 10).map(x => ' - ' + x));
  if (demurrageList.length) lines.push('', 'Near demurrage:', ...demurrageList.slice(0, 10).map(x => ' - ' + x));
  lines.push('', `Open Manifest: ${site}/app/`, '', 'You are getting this daily briefing from Manifest. You can turn it off in Settings, then Messages.');
  return lines.join('\n');
}

/** Is it inside the owner's sending hours (local time)? from/to are whole hours 0-23, to is exclusive; from > to wraps past midnight. */
export function inSendWindow(ms, tz, from = 8, to = 20) {
  const f = Number.isInteger(from) ? from : 8, t = Number.isInteger(to) ? to : 20, h = localParts(ms, tz).hour;
  if (f === t) return true;
  return f < t ? h >= f && h < t : h >= f || h < t;
}
