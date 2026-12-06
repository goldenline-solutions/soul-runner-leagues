// Time zone maths for scheduling, with no library: Intl does the work. Game times are stored as
// UTC instants; availability is stored as hours in the player's own time zone and turned into
// instants here, so daylight saving changes are handled for whichever week is asked about.

export const HOUR = 3600e3;
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

export function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formats = new Map();
function partsFormat(tz) {
  if (!formats.has(tz)) {
    formats.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }));
  }
  return formats.get(tz);
}

// The wall clock in `tz` at an instant: { day: 'YYYY-MM-DD', dow: 0 (Sunday) to 6, hour, minute }.
export function zoned(date, tz) {
  const p = Object.fromEntries(partsFormat(tz).formatToParts(date).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, dow: DOW.indexOf(p.weekday), hour: Number(p.hour) % 24, minute: Number(p.minute) };
}

const wallMs = z => Date.UTC(Number(z.day.slice(0, 4)), Number(z.day.slice(5, 7)) - 1, Number(z.day.slice(8, 10)), z.hour, z.minute);

// The instant at which the clock in `tz` shows `day` hour:minute. (An hour skipped by daylight
// saving comes out as the hour after it.)
export function zonedToUtc(day, hour, minute, tz) {
  const want = wallMs({ day, hour, minute });
  let t = want;
  for (let i = 0; i < 3; i++) {
    const diff = wallMs(zoned(new Date(t), tz)) - want;
    if (!diff) break;
    t -= diff;
  }
  return new Date(t);
}

export function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const realDay = day => /^\d{4}-\d{2}-\d{2}$/.test(String(day)) && !Number.isNaN(Date.parse(`${day}T12:00:00Z`))
  && new Date(`${day}T12:00:00Z`).toISOString().slice(0, 10) === day;

// "Sat, Dec 5, 8:00 PM EST": for places that cannot show a Discord timestamp (autocomplete, select menus).
export function formatWhen(date, tz) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date(date));
}

// Reads a typed time in the league's time zone and returns the instant, or null when it cannot be read.
//   "sat 8pm", "saturday 8:30 pm", "tomorrow 9pm", "tonight 10", "12/6 9pm", "dec 6 9pm", "2026-12-06 21:00", "9pm"
// A bare hour from 1 to 11 with no am/pm means the evening. A weekday means its next occurrence.
// A full ISO time with a zone ("2026-12-06T02:00:00Z") is taken as it is.
export function parseWhen(input, tz, now = new Date()) {
  const text = String(input ?? '').trim().toLowerCase().replace(/[,@]|\bat\b/g, ' ').replace(/\s+/g, ' ');
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}t[\d:.]+(z|[+-]\d{2}:?\d{2})$/.test(text)) {
    const d = new Date(text.toUpperCase());
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // The time is the last part: 8pm, 8:30pm, 8:30 pm, 20:30, 8.
  const m = /(?:^|\s)(\d{1,2})(?::(\d{2}))?\s*(am|pm|a|p)?$/.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] ?? 0), half = m[3]?.[0];
  if (hour > 23 || minute > 59 || (half && (hour < 1 || hour > 12))) return null;
  if (half) hour = (hour % 12) + (half === 'p' ? 12 : 0);
  else if (hour >= 1 && hour <= 11) hour += 12;
  const dayText = text.slice(0, m.index).replace(/\bt$/, '').trim();

  const today = zoned(now, tz);
  const at = day => zonedToUtc(day, hour, minute, tz);
  let day;
  if (!dayText || dayText === 'today' || dayText === 'tonight') {
    day = today.day;
    if (!dayText && at(day) <= now) day = addDays(day, 1);
  } else if (dayText === 'tomorrow') {
    day = addDays(today.day, 1);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(dayText)) {
    day = dayText;
  } else {
    const dow = DAY_NAMES.findIndex(n => dayText.length >= 3 && n.startsWith(dayText));
    const md = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(dayText);
    const named = /^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(dayText);
    const month = named ? MONTHS.findIndex(n => n.startsWith(named[1])) : -1;
    if (dow >= 0) {
      day = addDays(today.day, (dow - today.dow + 7) % 7);
      if (at(day) <= now) day = addDays(day, 7);
    } else if (md || month >= 0) {
      const mm = md ? Number(md[1]) : month + 1, dd = Number(md ? md[2] : named[2]);
      const given = md ? md[3] : named[3];
      const pad = n => String(n).padStart(2, '0');
      let year = given ? Number(given.length === 2 ? `20${given}` : given) : Number(today.day.slice(0, 4));
      day = `${year}-${pad(mm)}-${pad(dd)}`;
      // No year given and the date is already behind us: next year.
      if (!given && realDay(day) && at(day) <= now) day = `${++year}-${pad(mm)}-${pad(dd)}`;
    } else {
      return null;
    }
  }
  return realDay(day) ? at(day) : null;
}
