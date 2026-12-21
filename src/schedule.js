// Scheduling. Players say when they can usually play; a team's owners and captains see the times
// that suit both rosters and ask the other team for one; the other team accepts, denies or
// suggests another time. An accepted time becomes the matchup's game time (series.scheduled_at),
// shown on the site and posted in Discord. One time covers the whole best-of-3.
//
// Availability is a weekly grid of hours in the player's own time zone, plus single dates that
// differ. Everything else is in UTC instants. The site and the bot both call this file; nothing
// here talks to Discord.
//
// Who may act for a team: its owners and captains (team_staff, or the Owner / Captain role
// together with the team's role), and commissioners for any team. Callers pass `actor`:
//   { commissioner: true, name }  or  { commissioner: false, discordId, name, teams: [team ids by role] }
import { UserError, gameWinner } from './league.js';
import { HOUR, validTz, zoned, zonedToUtc, addDays, realDay } from './tz.js';

export const DEFAULT_TZ = 'America/New_York';
export const SERIES_HOURS = 2;         // how long a best-of-3 is taken to last
export const FULL_SIDE = 5;            // players a team needs on the court
const LEAD_MS = HOUR;                  // the soonest a recommended time starts
const MIN_NOTICE_MS = 10 * 60e3;       // the soonest a requested time starts
const MAX_AHEAD_MS = 120 * 24 * HOUR;
const MESSAGE_MAX = 300;
const MAX_OVERRIDES = 60;
const UPCOMING_SHOWN = 4, MAKEUPS_SHOWN = 3;
const LOCK = 'SELECT pg_advisory_xact_lock(727278)';

export const leagueTz = env => (validTz(env?.LEAGUE_TZ) ? env.LEAGUE_TZ : DEFAULT_TZ);
// The whole feature is off unless SCHEDULING=1, so it can be tried on the test server first.
export const schedulingOn = env => env?.SCHEDULING === '1';

const iso = d => new Date(d).toISOString();
const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// ---------- availability ----------

async function ownProfile(db, playerId, actor) {
  const player = await db.get('SELECT id, discord_tag, discord_id FROM players WHERE id = ?', playerId);
  if (!player) throw new UserError('Player not found.', 404);
  if (!actor.commissioner && player.discord_id !== actor.discordId) throw new UserError('You can only change your own availability. Claim your profile first.', 403);
  return player;
}

const overridesOf = (db, playerId) => db.all('SELECT day, hours FROM availability_overrides WHERE player_id = ? ORDER BY day', playerId);
const marks = list => list.map(() => '?').join(', ');

// { player_id, tag, tz, weekly, overrides: [{ day, hours }], updated_at }. tz and weekly are null
// until the player has saved a week.
export async function getAvailability(db, playerId, actor) {
  const player = await ownProfile(db, playerId, actor);
  const row = await db.get('SELECT tz, weekly, updated_at FROM player_availability WHERE player_id = ?', playerId);
  return {
    player_id: player.id, tag: player.discord_tag, tz: row?.tz ?? null, weekly: row?.weekly ?? null,
    updated_at: row?.updated_at ?? null, overrides: await overridesOf(db, playerId),
  };
}

// body: { tz, weekly: 168 x '0'/'1' (Sunday 00:00 first), overrides: [{ day: 'YYYY-MM-DD', hours: 24 x '0'/'1' }] }
export async function saveAvailability(db, playerId, actor, body, now = new Date()) {
  await ownProfile(db, playerId, actor);
  if (!validTz(body.tz)) throw new UserError('Unknown time zone.');
  if (!/^[01]{168}$/.test(String(body.weekly ?? ''))) throw new UserError('The weekly availability is not valid.');
  const list = Array.isArray(body.overrides) ? body.overrides : [];
  const oldest = addDays(zoned(now, body.tz).day, -1);
  const days = new Map();
  for (const o of list) {
    if (!realDay(o?.day) || !/^[01]{24}$/.test(String(o?.hours ?? ''))) throw new UserError('One of the date exceptions is not valid.');
    if (o.day >= oldest) days.set(o.day, o.hours); // dates already behind us are dropped
  }
  if (days.size > MAX_OVERRIDES) throw new UserError(`At most ${MAX_OVERRIDES} date exceptions. Remove some old ones.`);
  await db.tx(async t => {
    await t.run(`INSERT INTO player_availability (player_id, tz, weekly) VALUES (?, ?, ?)
      ON CONFLICT (player_id) DO UPDATE SET tz = excluded.tz, weekly = excluded.weekly, updated_at = now()`, playerId, body.tz, body.weekly);
    await t.run('DELETE FROM availability_overrides WHERE player_id = ?', playerId);
    for (const [day, hours] of days) await t.run('INSERT INTO availability_overrides (player_id, day, hours) VALUES (?, ?, ?)', playerId, day, hours);
  });
  return getAvailability(db, playerId, actor);
}

// Is this player free at one instant? av: { tz, weekly, overrides: Map(day -> hours) }.
function freeAt(av, date) {
  const z = zoned(date, av.tz);
  const day = av.overrides.get(z.day);
  return (day ? day[z.hour] : av.weekly[z.dow * 24 + z.hour]) === '1';
}
// Free for a whole best-of-3 starting at `start` (ms): every hour it touches is marked.
export function freeFor(av, start, hours = SERIES_HOURS) {
  for (let k = 0; k < hours; k++) if (!freeAt(av, new Date(start + k * HOUR))) return false;
  return freeAt(av, new Date(start + hours * HOUR - 60e3));
}

// A team's roster with each player's availability (av: null when they have not filled it in).
// cache: a Map the caller keeps for one answer, so a team that is in several matchups is read once.
async function rosterAvailability(db, teamId, cache = null) {
  if (cache?.has(teamId)) return cache.get(teamId);
  const rows = await db.all(`SELECT p.id, p.discord_tag AS tag, a.tz, a.weekly, a.updated_at
    FROM roster_slots rs JOIN players p ON p.id = rs.player_id
    LEFT JOIN player_availability a ON a.player_id = p.id WHERE rs.team_id = ? ORDER BY lower(p.discord_tag)`, teamId);
  const ids = rows.filter(r => r.weekly).map(r => r.id);
  const days = new Map(ids.map(id => [id, new Map()]));
  if (ids.length) {
    for (const o of await db.all(`SELECT player_id, day, hours FROM availability_overrides WHERE player_id IN (${marks(ids)})`, ...ids)) days.get(o.player_id).set(o.day, o.hours);
  }
  const out = rows.map(r => ({ id: r.id, tag: r.tag, updated_at: r.updated_at, av: r.weekly ? { tz: r.tz, weekly: r.weekly, overrides: days.get(r.id) } : null }));
  cache?.set(teamId, out);
  return out;
}

// ---------- matchups ----------

const SERIES = `SELECT s.id, s.league_id, s.stage, s.label, s.week_id, s.home_team_id, s.away_team_id, s.scheduled_at,
    l.name AS league, w.number AS week, w.start_date, w.date_label, th.name AS home_team, ta.name AS away_team
  FROM series s JOIN leagues l ON l.id = s.league_id LEFT JOIN weeks w ON w.id = s.week_id
  LEFT JOIN teams th ON th.id = s.home_team_id LEFT JOIN teams ta ON ta.id = s.away_team_id`;
// A team that withdrew from the season: its matchups are left out of scheduling.
const ACTIVE = 'NOT COALESCE(th.withdrawn, FALSE) AND NOT COALESCE(ta.withdrawn, FALSE)';
const STAGES = { qf: 'Quarterfinal', sf: 'Semifinal', final: 'Final' };

export const roundName = s => (s.stage === 'regular'
  ? (s.week ? `Weekend ${String(s.week).padStart(2, '0')}` : s.label || 'Regular season') : s.label || STAGES[s.stage] || s.stage);

async function seriesWins(db, seriesId) {
  const wins = { home: 0, away: 0 };
  for (const g of await db.all('SELECT home_score, away_score, forfeit FROM games WHERE series_id = ?', seriesId)) wins[gameWinner(g)]++;
  return wins;
}
const decided = wins => wins.home >= 2 || wins.away >= 2;
// The same for many matchups in one query: the ids of those that are played out.
async function decidedIds(db, seriesIds) {
  const wins = new Map();
  if (!seriesIds.length) return new Set();
  for (const g of await db.all(`SELECT series_id, home_score, away_score, forfeit FROM games WHERE series_id IN (${marks(seriesIds)})`, ...seriesIds)) {
    const w = wins.get(g.series_id) ?? wins.set(g.series_id, { home: 0, away: 0 }).get(g.series_id);
    w[gameWinner(g)]++;
  }
  return new Set([...wins].filter(([, w]) => decided(w)).map(([id]) => id));
}

export async function getSeries(db, seriesId) {
  const s = await db.get(`${SERIES} WHERE s.id = ?`, seriesId);
  if (!s) throw new UserError('Matchup not found.', 404);
  return s;
}

// A matchup a time can still be set for: both teams known, not played out.
async function openSeries(db, seriesId) {
  const s = await getSeries(db, seriesId);
  if (!s.home_team_id || !s.away_team_id) throw new UserError('The teams for this matchup are not set yet.', 409);
  if (decided(await seriesWins(db, s.id))) throw new UserError('This matchup has already been played.', 409);
  return s;
}

// The stretch of time recommendations are drawn from: the matchup's weekend (Friday to Sunday in
// the league's time zone) while it is still ahead, otherwise the next seven days.
export function seriesWindow(s, tz, now = new Date()) {
  const from = new Date(Math.ceil((now.getTime() + LEAD_MS) / HOUR) * HOUR);
  if (s.start_date) {
    const start = zonedToUtc(s.start_date, 0, 0, tz), end = zonedToUtc(addDays(s.start_date, 3), 0, 0, tz);
    if (end > from) return { from: start > from ? start : from, to: end, weekend: true };
  }
  return { from, to: new Date(from.getTime() + 7 * 24 * HOUR), weekend: false };
}

// Every hour of the matchup's window with who can play. Names are for the team's own staff; the
// callers below strip the other side's.
export async function seriesSlots(db, s, { tz = DEFAULT_TZ, now = new Date(), cache = null } = {}) {
  const win = seriesWindow(s, tz, now);
  const home = await rosterAvailability(db, s.home_team_id, cache), away = await rosterAvailability(db, s.away_team_id, cache);
  const span = SERIES_HOURS * HOUR;
  // Another game of either team that would overlap.
  const busy = (await db.all(`SELECT scheduled_at FROM series WHERE scheduled_at IS NOT NULL AND id <> ?
      AND (home_team_id IN (?, ?) OR away_team_id IN (?, ?)) AND scheduled_at > ?::timestamptz AND scheduled_at < ?::timestamptz`,
  s.id, s.home_team_id, s.away_team_id, s.home_team_id, s.away_team_id,
  iso(win.from.getTime() - span), iso(win.to.getTime() + span))).map(b => new Date(b.scheduled_at).getTime());
  const side = (roster, t) => {
    const known = roster.filter(p => p.av);
    const yes = known.filter(p => freeFor(p.av, t));
    return { yes: yes.length, names: yes.map(p => p.tag), out: known.filter(p => !yes.includes(p)).map(p => p.tag) };
  };
  const slots = [];
  for (let t = win.from.getTime(); t < win.to.getTime(); t += HOUR) {
    slots.push({ at: iso(t), home: side(home, t), away: side(away, t), clash: busy.some(b => Math.abs(b - t) < span) });
  }
  const summary = roster => ({
    roster: roster.length, submitted: roster.filter(p => p.av).length,
    players: roster.map(p => ({ id: p.id, tag: p.tag, submitted: Boolean(p.av), updated_at: p.updated_at })),
  });
  return { window: { from: iso(win.from), to: iso(win.to), weekend: win.weekend }, home: summary(home), away: summary(away), slots };
}

// How many players each side has free for a game starting at `at`: { home, away }, each
// { yes, roster, submitted }.
export async function freeCounts(db, s, at) {
  const t = new Date(at).getTime();
  const side = async teamId => {
    const roster = await rosterAvailability(db, teamId);
    return { yes: roster.filter(p => p.av && freeFor(p.av, t)).length, roster: roster.length, submitted: roster.filter(p => p.av).length };
  };
  return { home: await side(s.home_team_id), away: await side(s.away_team_id) };
}

// The best few start times: most players free on the shorter-handed side (a full five is enough),
// then most players free overall, then the earliest. Picks are at least two hours apart, so the
// list is not three neighbouring hours of the same evening.
export function recommend(data, limit = 5) {
  const cap = s => Math.min(s.home.yes, s.away.yes, FULL_SIDE);
  const ranked = data.slots.filter(s => !s.clash && s.home.yes + s.away.yes > 0)
    .sort((a, b) => cap(b) - cap(a) || (b.home.yes + b.away.yes) - (a.home.yes + a.away.yes) || a.at.localeCompare(b.at));
  const picks = [];
  for (const s of ranked) {
    if (picks.length >= limit) break;
    if (picks.some(p => Math.abs(new Date(p.at) - new Date(s.at)) < 2 * HOUR)) continue;
    picks.push(s);
  }
  return picks.map(s => ({
    at: s.at, home: s.home.yes, away: s.away.yes, home_roster: data.home.roster, away_roster: data.away.roster,
    full: s.home.yes >= FULL_SIDE && s.away.yes >= FULL_SIDE,
  }));
}

// Recommended times for a matchup, for anyone who may schedule it (and the bot's menus).
export async function recommendedTimes(db, seriesId, opts = {}) {
  const s = await openSeries(db, seriesId);
  const data = await seriesSlots(db, s, opts);
  return { series: s, window: data.window, home: data.home, away: data.away, times: recommend(data, opts.limit) };
}

// ---------- who may schedule ----------

const staffOf = (t, teamId, discordId) => t.get('SELECT role FROM team_staff WHERE team_id = ? AND discord_id = ?', teamId, String(discordId));

// An owner or captain of this team, by role or by /roster staff.
async function runsTeam(t, actor, teamId) {
  if (actor.teams?.includes(teamId)) return true;
  return Boolean(actor.discordId && await staffOf(t, teamId, actor.discordId));
}
const canSchedule = async (t, actor, teamId) => Boolean(actor.commissioner) || runsTeam(t, actor, teamId);

// The teams this person schedules for as an owner or captain (a commissioner's own teams only).
export async function schedulingTeams(db, actor) {
  if (!actor?.discordId) return [];
  const staff = (await db.all('SELECT team_id FROM team_staff WHERE discord_id = ?', String(actor.discordId))).map(r => r.team_id);
  return [...new Set([...staff, ...(actor.teams ?? [])])];
}

// Which side of the matchup the actor speaks for. `teamId` settles it when they run both teams
// or are a commissioner.
async function actingTeam(t, actor, s, teamId) {
  const sides = [s.home_team_id, s.away_team_id];
  if (teamId) {
    if (!sides.includes(teamId)) throw new UserError('That team is not in this matchup.');
    if (!(await canSchedule(t, actor, teamId))) throw new UserError('Only the team\'s owners and captains can schedule its games.', 403);
    return teamId;
  }
  const mine = [];
  for (const id of sides) if (await runsTeam(t, actor, id)) mine.push(id);
  if (mine.length === 1) return mine[0];
  if (actor.commissioner || mine.length > 1) throw new UserError('Say which team you are asking for.');
  throw new UserError('Only the owners and captains of these two teams can schedule this matchup.', 403);
}

// ---------- requests ----------

const REQUEST = `SELECT r.*, tf.name AS from_team, tt.name AS to_team, s.league_id, s.stage, s.label, s.home_team_id, s.away_team_id,
    l.name AS league, w.number AS week
  FROM schedule_requests r JOIN teams tf ON tf.id = r.from_team_id JOIN teams tt ON tt.id = r.to_team_id
  JOIN series s ON s.id = r.series_id JOIN leagues l ON l.id = s.league_id LEFT JOIN weeks w ON w.id = s.week_id`;

export const getRequest = (db, id) => db.get(`${REQUEST} WHERE r.id = ?`, id);

function proposedTime(at, now) {
  const when = new Date(at);
  if (!at || Number.isNaN(when.getTime())) throw new UserError('Choose a date and time.');
  if (when.getTime() < now.getTime() + MIN_NOTICE_MS) throw new UserError('That time has already passed. Choose a later one.');
  if (when.getTime() > now.getTime() + MAX_AHEAD_MS) throw new UserError('That is too far ahead.');
  return new Date(Math.round(when.getTime() / 60e3) * 60e3);
}

// Another game of either team within two hours of `when`, or null.
async function clashAt(t, s, when) {
  const span = SERIES_HOURS * HOUR;
  return t.get(`SELECT x.scheduled_at, th.name AS home_team, ta.name AS away_team FROM series x
      JOIN teams th ON th.id = x.home_team_id JOIN teams ta ON ta.id = x.away_team_id
    WHERE x.scheduled_at IS NOT NULL AND x.id <> ? AND (x.home_team_id IN (?, ?) OR x.away_team_id IN (?, ?))
      AND x.scheduled_at > ?::timestamptz AND x.scheduled_at < ?::timestamptz LIMIT 1`,
  s.id, s.home_team_id, s.away_team_id, s.home_team_id, s.away_team_id, iso(when.getTime() - span), iso(when.getTime() + span));
}

async function insertRequest(t, { s, fromTeamId, when, message, actor, source, counterOf = null }) {
  const toTeamId = fromTeamId === s.home_team_id ? s.away_team_id : s.home_team_id;
  if (s.scheduled_at && new Date(s.scheduled_at).getTime() === when.getTime()) throw new UserError('This matchup is already set for that time.', 409);
  const same = await t.get(`SELECT id FROM schedule_requests WHERE series_id = ? AND from_team_id = ? AND status = 'pending' AND proposed_at = ?::timestamptz`,
    s.id, toTeamId, iso(when));
  if (same) throw new UserError('The other team already asked for exactly that time. Accept their request instead.', 409);
  const clash = await clashAt(t, s, when);
  if (clash) throw new UserError(`That overlaps ${clash.home_team} vs ${clash.away_team}, already set for a time within two hours. Choose another time.`, 409);
  // A team has one open request per matchup: a new one replaces it.
  await t.run(`UPDATE schedule_requests SET status = 'superseded', responded_at = now() WHERE series_id = ? AND from_team_id = ? AND status = 'pending'`, s.id, fromTeamId);
  const row = await t.get(`INSERT INTO schedule_requests (series_id, from_team_id, to_team_id, proposed_at, message, source, created_by_discord_id, created_by_name, counter_of)
    VALUES (?, ?, ?, ?::timestamptz, ?, ?, ?, ?, ?) RETURNING id`,
  s.id, fromTeamId, toTeamId, iso(when), text(message, MESSAGE_MAX), source, actor.discordId ?? null, text(actor.name || 'Commissioner', 64), counterOf);
  return getRequest(t, row.id);
}

// One team asks the other for a game time.
export async function createRequest(db, { seriesId, teamId = null, at, message = '', actor, source = 'site', now = new Date() }) {
  const when = proposedTime(at, now);
  return db.tx(async t => {
    await t.get(LOCK);
    const s = await openSeries(t, seriesId);
    return insertRequest(t, { s, fromTeamId: await actingTeam(t, actor, s, teamId), when, message, actor, source });
  });
}

async function pendingRequest(t, requestId, now) {
  const r = await getRequest(t, requestId);
  if (!r) throw new UserError('Request not found.', 404);
  if (r.status !== 'pending') throw new UserError(`That request is no longer open (it was ${r.status}).`, 409);
  if (new Date(r.proposed_at) <= now) {
    await t.run("UPDATE schedule_requests SET status = 'expired', responded_at = now() WHERE id = ?", r.id);
    return { expired: true };
  }
  return r;
}

const close = (t, id, status, actor, note = '') => t.run(`UPDATE schedule_requests SET status = ?, responded_at = now(),
  responded_by_discord_id = ?, responded_by_name = ?, response_note = ? WHERE id = ?`,
status, actor.discordId ?? null, text(actor.name || 'Commissioner', 64), text(note, MESSAGE_MAX), id);

// action: 'accept' | 'deny' (the team that was asked) or 'cancel' (the team that asked).
// Accepting sets the matchup's game time and closes every other open request for it.
export async function respondRequest(db, { requestId, action, actor, note = '', now = new Date() }) {
  if (!['accept', 'deny', 'cancel'].includes(action)) throw new UserError('Unknown action.');
  const out = await db.tx(async t => {
    await t.get(LOCK);
    const r = await pendingRequest(t, requestId, now);
    if (r.expired) return r;
    const side = action === 'cancel' ? r.from_team_id : r.to_team_id;
    if (!(await canSchedule(t, actor, side))) {
      throw new UserError(action === 'cancel' ? 'Only the team that asked can cancel this request.'
        : `Only ${r.to_team}'s owners and captains can answer this request.`, 403);
    }
    if (action === 'accept') {
      const s = await openSeries(t, r.series_id);
      const clash = await clashAt(t, s, new Date(r.proposed_at));
      if (clash) throw new UserError(`That overlaps ${clash.home_team} vs ${clash.away_team}, already set for a time within two hours. Deny this one or suggest another time.`, 409);
      await t.run('UPDATE series SET scheduled_at = ?::timestamptz WHERE id = ?', iso(r.proposed_at), r.series_id);
      await t.run(`UPDATE schedule_requests SET status = 'superseded', responded_at = now() WHERE series_id = ? AND status = 'pending' AND id <> ?`, r.series_id, r.id);
    }
    await close(t, r.id, { accept: 'accepted', deny: 'denied', cancel: 'cancelled' }[action], actor, note);
    return getRequest(t, r.id);
  });
  if (out.expired) throw new UserError('That time has already passed, so the request expired.', 409);
  return out;
}

// The team that was asked suggests another time: the request is closed as countered and a new
// one goes back the other way.
export async function counterRequest(db, { requestId, at, message = '', actor, source = 'site', now = new Date() }) {
  const when = proposedTime(at, now);
  const out = await db.tx(async t => {
    await t.get(LOCK);
    const r = await pendingRequest(t, requestId, now);
    if (r.expired) return r;
    if (!(await canSchedule(t, actor, r.to_team_id))) throw new UserError(`Only ${r.to_team}'s owners and captains can answer this request.`, 403);
    if (new Date(r.proposed_at).getTime() === when.getTime()) throw new UserError('That is the time they asked for. Accept it instead.');
    const s = await openSeries(t, r.series_id);
    await close(t, r.id, 'countered', actor);
    return insertRequest(t, { s, fromTeamId: r.to_team_id, when, message, actor, source, counterOf: r.id });
  });
  if (out.expired) throw new UserError('That time has already passed, so the request expired.', 409);
  return out;
}

// Commissioner: set or clear a matchup's game time directly. at: an instant, or null to clear.
export async function setSeriesTime(db, seriesId, at) {
  const when = at === null || at === '' || at === undefined ? null : new Date(at);
  if (when && Number.isNaN(when.getTime())) throw new UserError('Choose a date and time.');
  return db.tx(async t => {
    await t.get(LOCK);
    const s = await getSeries(t, seriesId);
    await t.run('UPDATE series SET scheduled_at = ?::timestamptz WHERE id = ?', when ? iso(when) : null, s.id);
    await t.run(`UPDATE schedule_requests SET status = 'superseded', responded_at = now() WHERE series_id = ? AND status = 'pending'`, s.id);
    return getSeries(t, s.id);
  });
}

// Open requests whose time has come and gone.
export const expireRequests = (db, now = new Date()) => db.run(`UPDATE schedule_requests SET status = 'expired', responded_at = now()
  WHERE status = 'pending' AND proposed_at <= ?::timestamptz`, iso(now));

// ---------- what the pages and the bot read ----------

const publicRequest = r => ({
  id: r.id, series_id: r.series_id, from_team_id: r.from_team_id, to_team_id: r.to_team_id, from_team: r.from_team, to_team: r.to_team,
  proposed_at: r.proposed_at, message: r.message, status: r.status, source: r.source, created_by: r.created_by_name,
  responded_by: r.responded_by_name, response_note: r.response_note, counter_of: r.counter_of, created_at: r.created_at, responded_at: r.responded_at,
});

// Everything a team's owner or captain needs: who has filled in their week, and for each matchup
// still to play the best times, the hour-by-hour picture and the requests. The other team's
// players are counted, never named.
export async function teamScheduling(db, teamId, actor, { tz = DEFAULT_TZ, now = new Date() } = {}) {
  const team = await db.get('SELECT id, name, league_id FROM teams WHERE id = ?', teamId);
  if (!team) throw new UserError('Team not found.', 404);
  if (!(await canSchedule(db, actor, team.id))) throw new UserError('Only the team\'s owners and captains can see its scheduling page.', 403);

  const all = await db.all(`${SERIES} WHERE (s.home_team_id = ? OR s.away_team_id = ?) AND ${ACTIVE} AND s.home_team_id IS NOT NULL AND s.away_team_id IS NOT NULL
    ORDER BY w.start_date NULLS LAST, s.id`, team.id, team.id);
  const requests = await db.all(`${REQUEST} WHERE r.from_team_id = ? OR r.to_team_id = ? ORDER BY r.id DESC LIMIT 200`, team.id, team.id);
  const done = await decidedIds(db, all.map(s => s.id));
  const open = all.filter(s => !done.has(s.id));
  const today = zoned(now, tz).day;
  const ahead = s => !s.start_date || addDays(s.start_date, 2) >= today;
  const wanted = s => Boolean(s.scheduled_at) || requests.some(r => r.series_id === s.id && r.status === 'pending');
  const upcoming = open.filter(ahead), behind = open.filter(s => !ahead(s));
  const shown = new Set([...upcoming.slice(0, UPCOMING_SHOWN), ...behind.slice(-MAKEUPS_SHOWN), ...open.filter(wanted)]);

  const matchups = [];
  let players = null;
  const cache = new Map(); // this team's roster is in every matchup below
  for (const s of open.filter(x => shown.has(x))) {
    const data = await seriesSlots(db, s, { tz, now, cache });
    const home = s.home_team_id === team.id;
    const mine = home ? 'home' : 'away', theirs = home ? 'away' : 'home';
    players ??= data[mine].players;
    matchups.push({
      series_id: s.id, league: s.league, round: roundName(s), date_label: s.date_label ?? '', makeup: !ahead(s),
      opponent_id: home ? s.away_team_id : s.home_team_id, opponent: home ? s.away_team : s.home_team,
      scheduled_at: s.scheduled_at, window: data.window,
      mine: { roster: data[mine].roster, submitted: data[mine].submitted },
      theirs: { roster: data[theirs].roster, submitted: data[theirs].submitted },
      recommended: recommend(data).map(r => ({ at: r.at, mine: r[mine], theirs: r[theirs], full: r.full })),
      slots: data.slots.map(x => ({ at: x.at, mine: x[mine].yes, theirs: x[theirs].yes, out: x[mine].out, clash: x.clash })),
      requests: requests.filter(r => r.series_id === s.id).slice(0, 8).map(publicRequest),
    });
  }
  players ??= (await rosterAvailability(db, team.id)).map(p => ({ id: p.id, tag: p.tag, submitted: Boolean(p.av), updated_at: p.updated_at }));
  return { team, tz, series_hours: SERIES_HOURS, players, matchups };
}

// Matchups with a game time still ahead (or just started), soonest first.
export const upcomingGames = (db, { now = new Date(), limit = 25 } = {}) => db.all(`${SERIES}
  WHERE s.scheduled_at > ?::timestamptz ORDER BY s.scheduled_at, s.id LIMIT ?`, iso(now.getTime() - SERIES_HOURS * HOUR), limit);

// A team's matchups a request can still be made for (the bot's autocomplete).
export async function openMatchups(db, teamIds, { now = new Date(), tz = DEFAULT_TZ, limit = 25 } = {}) {
  if (!teamIds.length) return [];
  const rows = await db.all(`${SERIES} WHERE (s.home_team_id IN (${marks(teamIds)}) OR s.away_team_id IN (${marks(teamIds)})) AND ${ACTIVE}
    AND s.home_team_id IS NOT NULL AND s.away_team_id IS NOT NULL ORDER BY w.start_date NULLS LAST, s.id`, ...teamIds, ...teamIds);
  const today = zoned(now, tz).day;
  // Weekends gone by are left out: use the site for make-up games.
  const live = rows.filter(s => !(s.start_date && addDays(s.start_date, 2) < today && !s.scheduled_at));
  const done = await decidedIds(db, live.map(s => s.id));
  return live.filter(s => !done.has(s.id)).slice(0, limit);
}

// ---------- availability nudges ----------

// Who to remind before the coming weekend: players with no availability saved, on teams that
// still have a matchup without a game time in a weekend starting within the next seven days
// (or already under way). { week_start, round, send_at, teams: [{ team_id, team, players: [{ tag, discord_id }] }] },
// or null when no weekend is coming. send_at: `daysBefore` days before the Friday, at `hour` league time.
export async function nudgeList(db, { tz = DEFAULT_TZ, now = new Date(), daysBefore = 2, hour = 18 } = {}) {
  const today = zoned(now, tz).day;
  const rows = await db.all(`${SERIES} WHERE s.stage = 'regular' AND s.scheduled_at IS NULL AND ${ACTIVE} AND s.home_team_id IS NOT NULL AND s.away_team_id IS NOT NULL
    AND w.start_date >= ? AND w.start_date <= ? ORDER BY w.start_date, s.id`, addDays(today, -2), addDays(today, 7));
  if (!rows.length) return null;
  const weekStart = rows[0].start_date;
  const teams = new Map();
  const weekend = rows.filter(r => r.start_date === weekStart);
  const done = await decidedIds(db, weekend.map(s => s.id));
  for (const s of weekend) {
    if (done.has(s.id)) continue;
    for (const [id, name] of [[s.home_team_id, s.home_team], [s.away_team_id, s.away_team]]) teams.set(id, { name, league: s.league_id });
  }
  const out = [];
  for (const [teamId, { name: team, league }] of teams) {
    const players = await db.all(`SELECT p.discord_tag AS tag, p.discord_id FROM roster_slots rs JOIN players p ON p.id = rs.player_id
      WHERE rs.team_id = ? AND NOT EXISTS (SELECT 1 FROM player_availability a WHERE a.player_id = p.id) ORDER BY lower(p.discord_tag)`, teamId);
    if (players.length) out.push({ team_id: teamId, team, league_id: league, players });
  }
  out.sort((a, b) => a.team.localeCompare(b.team));
  return { week_start: weekStart, round: roundName(rows[0]), send_at: zonedToUtc(addDays(weekStart, -daysBefore), hour, 0, tz).toISOString(), teams: out };
}

// The Discord accounts to ping for a team: its owners and captains.
export const staffIds = async (db, teamId) => (await db.all('SELECT discord_id FROM team_staff WHERE team_id = ? ORDER BY role DESC', teamId)).map(r => r.discord_id);

// Requests whose Discord message is behind their status (new ones, and ones answered since).
export const requestsToAnnounce = db => db.all(`${REQUEST} WHERE r.announced_status IS DISTINCT FROM r.status ORDER BY r.id LIMIT 20`);
export const markRequestAnnounced = (db, id, status, message = null) => (message
  ? db.run('UPDATE schedule_requests SET announced_status = ?, discord_channel_id = ?, discord_message_id = ? WHERE id = ?', status, message.channelId, message.messageId, id)
  : db.run('UPDATE schedule_requests SET announced_status = ? WHERE id = ?', status, id));
