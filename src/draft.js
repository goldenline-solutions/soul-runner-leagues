// The pre-season draft. Premier League owners take turns picking players for their open roster
// slots, in an order the commissioner sets; the same order is used every round.
//
// The pool is:
//   - every player who is not on a roster (they can take their own name out), and
//   - G-League players their team did not protect. Each G-League team protects five players (its
//     five starting slots until the owner chooses); the rest are in the pool unless they opt out.
// Nobody on a Premier roster is in the pool. A drafted G-League player leaves their G-League team.
//
// Each pick has a clock. When it runs out the team gets the first name on its wish list that is
// still in the pool, or the best player available (points per game). A team with a full roster is
// skipped. The draft ends when every roster is full, the pool is empty, the rounds run out, or a
// whole round goes by without a pick.
//
// Nothing here keeps a timer running: advance() does whatever is due, and is called on every read
// of the draft (the page polls) and by the bot's tick. So it works on serverless hosting too.
//
// A team's owners and its captains pick for it and keep its wish list.
//
// Callers pass `viewer`: { commissioner, discordId, name, teams: [team ids owned through Discord roles],
// staffTeams: [team ids owned or captained through Discord roles] }.
// Nothing here talks to Discord (bot/draft.js does).
import { ROSTER_SLOTS } from './seed.js';
import { UserError } from './league.js';
import { lockRosters } from './roster.js';

export const PROTECT_MAX = 5;
export const STARTERS = ['PG', 'SG', 'SF', 'PF', 'C'];
export const DRAFT_LEAGUE = 'premier';
export const FEEDER_LEAGUE = 'affiliate';
export const DEFAULT_ROUNDS = 2;
export const DEFAULT_PICK_SECONDS = 180;
const ADD_TIME_MS = 30_000;
const QUEUE_MAX = 60;
const LOCK = 'SELECT pg_advisory_xact_lock(727279)';
const ANON = { commissioner: false, discordId: null, name: '', teams: [] };

// The whole feature is off unless DRAFT=1, so it can be tried on the test server first.
export const draftOn = env => env?.DRAFT === '1';

const iso = d => (d ? new Date(d).toISOString() : null);
const ms = d => new Date(d).getTime();
const one = n => Math.round(n * 10) / 10;

export const currentDraft = db => db.get('SELECT * FROM drafts ORDER BY id DESC LIMIT 1');
export const orderOf = d => JSON.parse(d.pick_order || '[]');

// Pick number n -> { overall, round, pick, team_id }. The same order every round.
export function turnOf(d, n) {
  const order = orderOf(d), T = order.length;
  return { overall: n, round: Math.floor((n - 1) / T) + 1, pick: ((n - 1) % T) + 1, team_id: order[(n - 1) % T] };
}

// Players can declare, opt out and be protected until the deadline (or until the draft goes live).
export const entriesOpen = (d, now = new Date()) => ['setup', 'open'].includes(d.status) && (!d.declare_by || ms(d.declare_by) > ms(now));

// ---------- who is where ----------

// Every roster spot in both leagues, and what follows from them.
async function rosters(t) {
  const rows = await t.all(`SELECT rs.team_id, rs.slot, rs.player_id, tm.league_id, tm.name AS team, p.discord_tag AS tag
    FROM roster_slots rs JOIN teams tm ON tm.id = rs.team_id LEFT JOIN players p ON p.id = rs.player_id`);
  const premier = new Set(), feeder = new Map(), open = new Map();
  for (const r of rows) {
    if (!r.player_id) open.set(r.team_id, (open.get(r.team_id) ?? 0) + 1);
    else if (r.league_id === DRAFT_LEAGUE) premier.add(r.player_id);
    else if (r.league_id === FEEDER_LEAGUE) feeder.set(r.player_id, r);
  }
  return { rows, premier, feeder, open };
}

// The players each G-League team keeps: its saved list, or its five starting slots.
async function protectedIds(t, d, r) {
  const saved = new Set((await t.all('SELECT team_id FROM draft_protected_saved WHERE draft_id = ?', d.id)).map(x => x.team_id));
  const listed = await t.all('SELECT team_id, player_id FROM draft_protected WHERE draft_id = ?', d.id);
  const out = new Set();
  for (const [playerId, spot] of r.feeder) {
    const keep = saved.has(spot.team_id)
      ? listed.some(x => x.team_id === spot.team_id && x.player_id === playerId)
      : STARTERS.includes(spot.slot);
    if (keep) out.add(playerId);
  }
  return { ids: out, saved };
}

// Map of player id -> { player_id, source, from_team_id, from_slot }: everyone who can be picked now.
async function poolIndex(t, d, r = null) {
  r ??= await rosters(t);
  const prot = await protectedIds(t, d, r);
  const entries = new Map((await t.all('SELECT player_id, kind FROM draft_entries WHERE draft_id = ?', d.id)).map(e => [e.player_id, e.kind]));
  const taken = new Set((await t.all('SELECT player_id FROM draft_picks WHERE draft_id = ? AND player_id IS NOT NULL', d.id)).map(x => x.player_id));
  const pool = new Map();
  for (const [playerId, spot] of r.feeder) {
    if (r.premier.has(playerId) || taken.has(playerId) || prot.ids.has(playerId) || entries.get(playerId) === 'optout') continue;
    pool.set(playerId, { player_id: playerId, source: 'gleague', from_team_id: spot.team_id, from_slot: spot.slot });
  }
  // Everyone with no team at all is in, unless they took their name out.
  const rostered = new Set(r.rows.map(x => x.player_id).filter(Boolean));
  for (const { id } of await t.all('SELECT id FROM players')) {
    if (rostered.has(id) || taken.has(id) || entries.get(id) === 'optout') continue;
    pool.set(id, { player_id: id, source: 'free', from_team_id: null, from_slot: null });
  }
  return { pool, prot, entries, taken, r };
}

// ---------- stats for the pool ----------

// Season numbers for every player with a box score, plus what they did in imported past seasons.
async function statLines(t) {
  const now = await t.all(`SELECT player_id, COUNT(*)::int AS gp, SUM(pts)::int AS pts, SUM(reb)::int AS reb, SUM(ast)::int AS ast,
      SUM(stl)::int AS stl, SUM(blk)::int AS blk, SUM(fgm)::int AS fgm, SUM(fga)::int AS fga, SUM(tpm)::int AS tpm, SUM(tpa)::int AS tpa
    FROM box_scores GROUP BY player_id`);
  const past = await t.all(`SELECT pp.player_id, COUNT(*)::int AS gp, COALESCE(SUM(b.pts), 0)::int AS pts, COALESCE(SUM(b.reb), 0)::int AS reb,
      COALESCE(SUM(b.ast), 0)::int AS ast
    FROM past_box_scores b JOIN past_people pp ON pp.id = b.person_id WHERE pp.player_id IS NOT NULL GROUP BY pp.player_id`);
  const pct = (m, a) => (a ? one((m / a) * 100) : null);
  const out = new Map();
  for (const s of now) {
    out.set(s.player_id, {
      gp: s.gp, ppg: one(s.pts / s.gp), rpg: one(s.reb / s.gp), apg: one(s.ast / s.gp), spg: one(s.stl / s.gp), bpg: one(s.blk / s.gp),
      fg: pct(s.fgm, s.fga), tp: pct(s.tpm, s.tpa), past: null,
    });
  }
  for (const s of past) {
    const line = out.get(s.player_id) ?? out.set(s.player_id, { gp: 0, ppg: 0, rpg: 0, apg: 0, spg: 0, bpg: 0, fg: null, tp: null, past: null }).get(s.player_id);
    line.past = { gp: s.gp, ppg: one(s.pts / s.gp), rpg: one(s.reb / s.gp), apg: one(s.ast / s.gp) };
  }
  return out;
}
const NO_STATS = { gp: 0, ppg: 0, rpg: 0, apg: 0, spg: 0, bpg: 0, fg: null, tp: null, past: null };
// "Best available": points per game this season, else in a past season, else nothing to go on.
const rankValue = s => (s.gp ? s.ppg : s.past ? s.past.ppg * 0.9 : -1);

const positionList = text => (text ? String(text).split(',') : []);

// Saves the positions the bot read from Discord roles. byDiscordId: Map of Discord id -> ['PG', 'SG'].
// Players whose Discord account is not in the map are left as they are. Returns how many changed;
// when any did, the draft page is told to reload.
export async function savePositions(db, byDiscordId) {
  let changed = 0;
  for (const p of await db.all('SELECT id, discord_id, positions FROM players WHERE discord_id IS NOT NULL')) {
    if (!byDiscordId.has(p.discord_id)) continue;
    const next = byDiscordId.get(p.discord_id).join(',');
    if (next === p.positions) continue;
    await db.run('UPDATE players SET positions = ? WHERE id = ?', next, p.id);
    changed++;
  }
  if (changed) await db.run("UPDATE drafts SET rev = rev + 1 WHERE status <> 'complete'");
  return changed;
}

// The pool as a list, best available first, with each player's numbers.
// stats: the statLines() result, when the caller already has it.
async function poolList(t, d, index = null, stats = null) {
  index ??= await poolIndex(t, d);
  if (!index.pool.size) return [];
  stats ??= await statLines(t);
  const people = new Map((await t.all(`SELECT p.id, p.discord_tag AS tag, p.photo_version, p.positions,
      (SELECT a.name FROM player_archetypes a WHERE a.player_id = p.id ORDER BY a.updated_at DESC LIMIT 1) AS archetype
    FROM players p`)).map(p => [p.id, p]));
  const list = [];
  for (const e of index.pool.values()) {
    const p = people.get(e.player_id);
    if (!p) continue;
    list.push({ ...e, tag: p.tag, photo_version: p.photo_version, positions: positionList(p.positions), archetype: p.archetype ?? null, stats: stats.get(e.player_id) ?? NO_STATS });
  }
  return list.sort((a, b) => rankValue(b.stats) - rankValue(a.stats) || b.stats.gp - a.stats.gp || a.tag.localeCompare(b.tag));
}

// ---------- who may act ----------

async function ownsTeam(t, viewer, teamId) {
  if (viewer?.commissioner) return true;
  if (!viewer?.discordId) return false;
  if (viewer.teams?.includes(teamId)) return true;
  return Boolean(await t.get("SELECT 1 AS x FROM team_staff WHERE team_id = ? AND discord_id = ? AND role = 'owner'", teamId, String(viewer.discordId)));
}

// Owners and captains both pick for their team and keep its wish list.
async function runsTeam(t, viewer, teamId) {
  if (viewer?.commissioner) return true;
  if (!viewer?.discordId) return false;
  if (viewer.teams?.includes(teamId) || viewer.staffTeams?.includes(teamId)) return true;
  return Boolean(await t.get('SELECT 1 AS x FROM team_staff WHERE team_id = ? AND discord_id = ?', teamId, String(viewer.discordId)));
}

// The teams this person owns (team_staff, or the Owner role with the team's role), as ids.
// captains: the teams they captain count too.
async function ownedTeams(t, viewer, { captains = false } = {}) {
  if (!viewer?.discordId) return [];
  const staff = (await t.all(`SELECT team_id FROM team_staff WHERE discord_id = ?${captains ? '' : " AND role = 'owner'"}`, String(viewer.discordId))).map(x => x.team_id);
  return [...new Set([...staff, ...(viewer.teams ?? []), ...(captains ? viewer.staffTeams ?? [] : [])])];
}

// Runs fn(t, draft) under the draft lock and bumps the draft's revision.
async function mutate(db, fn) {
  return db.tx(async t => {
    await t.get(LOCK);
    const d = await currentDraft(t);
    if (!d) throw new UserError('There is no draft yet.', 404);
    const result = await fn(t, d);
    await t.run('UPDATE drafts SET rev = rev + 1 WHERE id = ?', d.id);
    return result;
  });
}

// ---------- setting a draft up (commissioners) ----------

const when = (v, label, now) => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new UserError(`${label} is not a valid date and time.`);
  if (now && d.getTime() <= now.getTime()) throw new UserError(`${label} has to be in the future.`);
  return d.toISOString();
};

// ---------- approved sign-ups (src/signup.js) are in the pool without declaring ----------
// They count as declared: only while they have no team, and they can still take their name out.

const DECLARE = `INSERT INTO draft_entries (draft_id, player_id, kind) VALUES (?, ?, 'declared') ON CONFLICT (draft_id, player_id) DO NOTHING`;

// A sign-up was just approved: put its player into the draft that is being set up, if there is one.
export async function declareSignup(t, playerId, now = new Date()) {
  await t.get(LOCK);
  const d = await currentDraft(t);
  if (!d || !entriesOpen(d, now)) return false;
  await t.run(DECLARE, d.id, playerId);
  await t.run('UPDATE drafts SET rev = rev + 1 WHERE id = ?', d.id);
  return true;
}

// A new draft starts with every sign-up approved since the draft before it ended.
async function declareSignups(t, d, previous) {
  const since = previous?.completed_at ? ms(previous.completed_at) : 0;
  for (const r of await t.all("SELECT data, created_at FROM registrations WHERE kind = 'player' AND status = 'approved' ORDER BY id")) {
    const data = JSON.parse(r.data);
    if (data.form !== 'signup' || Date.parse(`${r.created_at.replace(' ', 'T')}Z`) < since) continue;
    const player = await t.get('SELECT id FROM players WHERE lower(discord_tag) = lower(?)', data.discordTag);
    if (player) await t.run(DECLARE, d.id, player.id);
  }
}

export async function createDraft(db, body = {}, { now = new Date() } = {}) {
  return db.tx(async t => {
    await t.get(LOCK);
    const d = await currentDraft(t);
    if (d && d.status !== 'complete') throw new UserError('There is already a draft. Delete it first, or finish it.', 409);
    const order = (await t.all('SELECT id FROM teams WHERE league_id = ? ORDER BY name', DRAFT_LEAGUE)).map(x => x.id);
    await t.run('INSERT INTO drafts (pick_order, rounds, pick_seconds) VALUES (?, ?, ?)', JSON.stringify(order), DEFAULT_ROUNDS, DEFAULT_PICK_SECONDS);
    await declareSignups(t, await currentDraft(t), d);
    return Object.keys(body).length ? applySettings(t, await currentDraft(t), body, now) : currentDraft(t);
  });
}

async function applySettings(t, d, body, now) {
  const name = body.name === undefined ? d.name : String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Premier League Draft';
  const int = (v, lo, hi, label, old) => {
    if (v === undefined) return old;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new UserError(`${label} must be between ${lo} and ${hi}.`);
    return n;
  };
  const pickSeconds = int(body.pick_seconds, 15, 3600, 'Seconds per pick', d.pick_seconds);
  const rounds = int(body.rounds, 1, ROSTER_SLOTS.length, 'Rounds', d.rounds);
  // A time already saved is not checked again, so saving other settings later still works.
  const same = (a, b) => iso(a) === iso(b || null);
  const startsAt = body.starts_at === undefined ? iso(d.starts_at) : same(d.starts_at, body.starts_at) ? iso(d.starts_at) : when(body.starts_at, 'The draft time', now);
  const declareBy = body.declare_by === undefined ? iso(d.declare_by) : same(d.declare_by, body.declare_by) ? iso(d.declare_by) : when(body.declare_by, 'The deadline', now);
  if (startsAt && declareBy && ms(declareBy) > ms(startsAt)) throw new UserError('The deadline has to be before the draft starts.');
  let order = orderOf(d);
  if (body.order !== undefined) {
    const ids = (Array.isArray(body.order) ? body.order : []).map(Number);
    const valid = new Set((await t.all('SELECT id FROM teams WHERE league_id = ?', DRAFT_LEAGUE)).map(x => x.id));
    if (!ids.length) throw new UserError('Put at least one team in the draft order.');
    if (new Set(ids).size !== ids.length || ids.some(id => !valid.has(id))) throw new UserError('The draft order has to be Premier League teams, each one once.');
    if (JSON.stringify(ids) !== JSON.stringify(order)) {
      if (!['setup', 'open'].includes(d.status)) throw new UserError('The order cannot change once the draft has started.', 409);
      order = ids;
    }
  }
  if (rounds !== d.rounds && !['setup', 'open'].includes(d.status)) throw new UserError('The number of rounds cannot change once the draft has started.', 409);
  await t.run(`UPDATE drafts SET name = ?, starts_at = ?::timestamptz, declare_by = ?::timestamptz, pick_seconds = ?, rounds = ?, pick_order = ?,
    announced_soon = CASE WHEN starts_at IS DISTINCT FROM ?::timestamptz THEN false ELSE announced_soon END WHERE id = ?`,
  name, startsAt, declareBy, pickSeconds, rounds, JSON.stringify(order), startsAt, d.id);
  return currentDraft(t);
}

export const updateDraft = (db, body, { now = new Date() } = {}) => mutate(db, (t, d) => {
  if (d.status === 'complete') throw new UserError('That draft is over. Start a new one.', 409);
  return applySettings(t, d, body, now);
});

// Deletes the draft and everything in it. Rosters stay as they are.
export async function deleteDraft(db) {
  const d = await currentDraft(db);
  if (!d) throw new UserError('There is no draft yet.', 404);
  await db.run('DELETE FROM drafts WHERE id = ?', d.id);
  return { ok: true };
}

// ---------- the clock ----------

async function recordTurn(t, d, n, f = {}) {
  const turn = turnOf(d, n);
  await t.run(`INSERT INTO draft_picks (draft_id, overall, round, pick_in_round, team_id, player_id, slot, from_team_id, from_slot,
      was_free_agent, passed, auto, by_discord_id, by_name, announced) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  d.id, n, turn.round, turn.pick, turn.team_id, f.playerId ?? null, f.slot ?? null, f.fromTeamId ?? null, f.fromSlot ?? null,
  Boolean(f.wasFreeAgent), f.passed ?? null, f.auto ?? null, f.by?.discordId ?? null, String(f.by?.name ?? '').slice(0, 64),
  f.passed === 'full'); // a skipped full roster is not news: the bot does not post it
}

// Puts the next team that can still pick on the clock, starting at pick `from`, or ends the draft.
async function settle(t, d, from, now) {
  const order = orderOf(d), T = order.length, last = d.rounds * T;
  const index = await poolIndex(t, d);
  const open = id => index.r.open.get(id) ?? 0;
  let n = from, over = !index.pool.size || order.every(id => !open(id));
  while (!over) {
    if (n > last) { over = true; break; }
    if (n - 1 >= T) {
      // A whole round of turns with no pick: nobody wants (or can take) anyone left.
      const prev = await t.all('SELECT passed FROM draft_picks WHERE draft_id = ? AND overall >= ? AND overall < ?', d.id, n - T, n);
      if (prev.length === T && prev.every(p => p.passed)) { over = true; break; }
    }
    if (open(order[(n - 1) % T])) break;
    await recordTurn(t, d, n, { passed: 'full' });
    n++;
  }
  if (over) {
    await t.run("UPDATE drafts SET status = 'complete', current_pick = NULL, clock_ends_at = NULL, clock_left_ms = NULL, completed_at = ?::timestamptz WHERE id = ?", iso(now), d.id);
  } else {
    await t.run("UPDATE drafts SET status = 'live', current_pick = ?, clock_ends_at = ?::timestamptz, clock_left_ms = NULL WHERE id = ?",
      n, iso(ms(now) + d.pick_seconds * 1000), d.id);
  }
}

// Gives the team on the clock a player: off their old G-League team, onto this roster.
async function take(t, d, turn, playerId, { by = null, auto = null, now }) {
  await lockRosters(t);
  const { pool } = await poolIndex(t, d);
  const entry = pool.get(playerId);
  if (!entry) throw new UserError('That player is not in the draft pool (already picked, protected, or on a Premier roster).', 409);
  const empty = (await t.all('SELECT slot FROM roster_slots WHERE team_id = ? AND player_id IS NULL', turn.team_id)).map(x => x.slot);
  const slot = ROSTER_SLOTS.find(s => empty.includes(s));
  if (!slot) throw new UserError('That roster is full.', 409);
  const player = await t.get('SELECT free_agent FROM players WHERE id = ?', playerId);
  if (entry.from_team_id) await t.run('UPDATE roster_slots SET player_id = NULL WHERE team_id = ? AND slot = ? AND player_id = ?', entry.from_team_id, entry.from_slot, playerId);
  await t.run('UPDATE roster_slots SET player_id = ? WHERE team_id = ? AND slot = ?', playerId, turn.team_id, slot);
  await t.run('UPDATE players SET free_agent = false WHERE id = ?', playerId);
  // The move log is what gives the player their new team role in Discord (bot/roster.js).
  await t.run("INSERT INTO roster_moves (player_id, action, from_team_id, to_team_id, by_discord_id, source) VALUES (?, ?, ?, ?, ?, 'site')",
    playerId, entry.from_team_id ? 'move' : 'sign', entry.from_team_id, turn.team_id, by?.discordId ?? null);
  await t.run('DELETE FROM draft_queue WHERE draft_id = ? AND player_id = ?', d.id, playerId);
  await recordTurn(t, d, turn.overall, { playerId, slot, fromTeamId: entry.from_team_id, fromSlot: entry.from_slot, wasFreeAgent: player.free_agent, auto, by });
  await settle(t, d, turn.overall + 1, now);
}

// The clock ran out: the first wish-list name still in the pool, else the best player available.
async function autoPick(t, d, now) {
  const turn = turnOf(d, d.current_pick);
  const index = await poolIndex(t, d);
  if (!index.pool.size || !(index.r.open.get(turn.team_id) ?? 0)) return settle(t, d, d.current_pick, now);
  const queue = await t.all('SELECT player_id FROM draft_queue WHERE draft_id = ? AND team_id = ? ORDER BY rank', d.id, turn.team_id);
  const wish = queue.find(q => index.pool.has(q.player_id));
  const best = wish ? null : (await poolList(t, d, index))[0];
  return take(t, d, turn, wish?.player_id ?? best.player_id, { auto: wish ? 'queue' : 'best', now });
}

async function goLive(t, d, now) {
  if (!orderOf(d).length) throw new UserError('Set the draft order first.', 409);
  if (!(await poolIndex(t, d)).pool.size) throw new UserError('Nobody is in the draft pool yet.', 409);
  await settle(t, d, 1, now);
}

// Does whatever is due: starts the draft at its start time, and makes the pick for a team whose
// clock ran out. One late pick per call, and the next clock starts from now, so a draft nobody was
// watching does not race through every pick at once. Returns true when something changed.
export async function advance(db, now = new Date()) {
  const d = await currentDraft(db);
  const due = x => Boolean(x) && ((x.status === 'open' && x.starts_at && ms(x.starts_at) <= ms(now) && orderOf(x).length)
    || (x.status === 'live' && (!x.clock_ends_at || ms(x.clock_ends_at) <= ms(now))));
  if (!due(d)) return false;
  return db.tx(async t => {
    await t.get(LOCK);
    const fresh = await currentDraft(t);
    if (!due(fresh)) return false;
    if (fresh.status === 'open') {
      if (!(await poolIndex(t, fresh)).pool.size) return false; // nobody to pick yet: the countdown stays at zero
      await settle(t, fresh, 1, now);
    } else await autoPick(t, fresh, now);
    await t.run('UPDATE drafts SET rev = rev + 1 WHERE id = ?', fresh.id);
    return true;
  });
}

// ---------- commissioner controls ----------

export async function control(db, action, { now = new Date(), viewer = null } = {}) {
  if (action === 'undo') return undo(db, { now, viewer });
  return mutate(db, async (t, d) => {
    const need = (...statuses) => {
      if (!statuses.includes(d.status)) throw new UserError(`The draft is ${d.status === 'setup' ? 'still being set up' : d.status}: that does not apply now.`, 409);
    };
    if (action === 'open') {
      need('setup');
      await t.run("UPDATE drafts SET status = 'open' WHERE id = ?", d.id);
    } else if (action === 'hide') {
      need('open');
      await t.run("UPDATE drafts SET status = 'setup', announced_open = false WHERE id = ?", d.id);
    } else if (action === 'start') {
      need('setup', 'open');
      await goLive(t, d, now);
    } else if (action === 'pause') {
      need('live');
      await t.run("UPDATE drafts SET status = 'paused', clock_left_ms = ?, clock_ends_at = NULL WHERE id = ?", Math.max(0, ms(d.clock_ends_at) - ms(now)), d.id);
    } else if (action === 'resume') {
      need('paused');
      await t.run("UPDATE drafts SET status = 'live', clock_ends_at = ?::timestamptz, clock_left_ms = NULL WHERE id = ?", iso(ms(now) + (d.clock_left_ms ?? d.pick_seconds * 1000)), d.id);
    } else if (action === 'addtime') {
      need('live', 'paused');
      if (d.status === 'live') await t.run('UPDATE drafts SET clock_ends_at = ?::timestamptz WHERE id = ?', iso(Math.max(ms(d.clock_ends_at), ms(now)) + ADD_TIME_MS), d.id);
      else await t.run('UPDATE drafts SET clock_left_ms = ? WHERE id = ?', (d.clock_left_ms ?? 0) + ADD_TIME_MS, d.id);
    } else if (action === 'end') {
      need('live', 'paused');
      await t.run("UPDATE drafts SET status = 'complete', current_pick = NULL, clock_ends_at = NULL, clock_left_ms = NULL, completed_at = ?::timestamptz WHERE id = ?", iso(now), d.id);
    } else throw new UserError('Unknown draft action.');
    return { ok: true };
  });
}

// Takes back the last turn (a pick or a pass): the player returns to where they were, and that
// team is on the clock again with a full clock.
async function undo(db, { now, viewer }) {
  return mutate(db, async (t, d) => {
    if (!['live', 'paused', 'complete'].includes(d.status)) throw new UserError('The draft has not started.', 409);
    const last = await t.get(`SELECT k.*, p.discord_tag AS tag, tm.name AS team FROM draft_picks k
      LEFT JOIN players p ON p.id = k.player_id JOIN teams tm ON tm.id = k.team_id
      WHERE k.draft_id = ? AND (k.passed IS NULL OR k.passed = 'pass') ORDER BY k.overall DESC LIMIT 1`, d.id);
    if (!last) throw new UserError('There is no pick to undo.', 404);
    await lockRosters(t);
    if (last.player_id) {
      await t.run('UPDATE roster_slots SET player_id = NULL WHERE team_id = ? AND player_id = ?', last.team_id, last.player_id);
      let back = null;
      if (last.from_team_id) {
        const empty = (await t.all('SELECT slot FROM roster_slots WHERE team_id = ? AND player_id IS NULL', last.from_team_id)).map(x => x.slot);
        back = empty.includes(last.from_slot) ? last.from_slot : ROSTER_SLOTS.find(s => empty.includes(s)) ?? null;
        if (back) await t.run('UPDATE roster_slots SET player_id = ? WHERE team_id = ? AND slot = ?', last.player_id, last.from_team_id, back);
      }
      await t.run('UPDATE players SET free_agent = ? WHERE id = ?', !back && (last.was_free_agent || Boolean(last.from_team_id)), last.player_id);
      await t.run("INSERT INTO roster_moves (player_id, action, from_team_id, to_team_id, by_discord_id, source) VALUES (?, ?, ?, ?, ?, 'site')",
        last.player_id, back ? 'move' : 'release', last.team_id, back ? last.from_team_id : null, viewer?.discordId ?? null);
    }
    await t.run('DELETE FROM draft_picks WHERE draft_id = ? AND overall >= ?', d.id, last.overall);
    const notice = last.announced ? `Pick ${last.overall} was taken back by a commissioner${last.tag ? ` (${last.team}: ${last.tag})` : ` (${last.team} passed)`}. **${last.team}** are on the clock again.` : null;
    await t.run(`UPDATE drafts SET status = 'live', current_pick = ?, clock_ends_at = ?::timestamptz, clock_left_ms = NULL, completed_at = NULL,
      announced_complete = false, clock_pinged_pick = NULL, pending_notice = COALESCE(?, pending_notice) WHERE id = ?`,
    last.overall, iso(ms(now) + d.pick_seconds * 1000), notice, d.id);
    return { ok: true, overall: last.overall };
  });
}

// ---------- picking ----------

async function liveTurn(t, d, viewer, teamId) {
  if (d.status !== 'live') throw new UserError(d.status === 'paused' ? 'The draft is paused.' : 'The draft is not live.', 409);
  const turn = turnOf(d, d.current_pick);
  if (teamId && Number(teamId) !== turn.team_id) throw new UserError('That team is not on the clock any more.', 409);
  if (!(await runsTeam(t, viewer, turn.team_id))) {
    const team = await t.get('SELECT name FROM teams WHERE id = ?', turn.team_id);
    throw new UserError(`${team.name} are on the clock. Only their owner, their captain or a commissioner can pick for them.`, 403);
  }
  return turn;
}

export const pick = (db, { playerId, teamId = null, viewer, now = new Date() }) => mutate(db, async (t, d) => {
  const turn = await liveTurn(t, d, viewer, teamId);
  await take(t, d, turn, Number(playerId), { by: viewer, now });
  return { ok: true, overall: turn.overall };
});

// Gives up this turn. The team picks again next round.
export const pass = (db, { teamId = null, viewer, now = new Date() }) => mutate(db, async (t, d) => {
  const turn = await liveTurn(t, d, viewer, teamId);
  await recordTurn(t, d, turn.overall, { passed: 'pass', by: viewer });
  await settle(t, d, turn.overall + 1, now);
  return { ok: true, overall: turn.overall };
});

// ---------- the pool: declaring, opting out, protecting ----------

// Puts a player in the pool or takes them out. Players do it for themselves (a claimed profile),
// commissioners for anyone. A player with no team and an unprotected G-League player are in
// already, and opt out.
export const setEntry = (db, { viewer, playerId = null, inPool, now = new Date() }) => mutate(db, async (t, d) => {
  if (d.status === 'complete') throw new UserError('That draft is over.', 409);
  const own = viewer?.discordId ? await t.get('SELECT id FROM players WHERE discord_id = ?', String(viewer.discordId)) : null;
  const id = viewer?.commissioner && playerId ? Number(playerId) : own?.id;
  if (!id) throw new UserError('Claim your player profile first, then declare for the draft.', 403);
  if (!viewer?.commissioner && !entriesOpen(d, now)) throw new UserError('The deadline to change this has passed. Ask a commissioner.', 409);
  const player = await t.get('SELECT id, discord_tag FROM players WHERE id = ?', id);
  if (!player) throw new UserError('Player not found.', 404);
  const { r, prot, taken } = await poolIndex(t, d);
  if (taken.has(id)) throw new UserError(`${player.discord_tag} has already been drafted.`, 409);
  if (r.premier.has(id)) throw new UserError(`${player.discord_tag} is on a Premier League roster, so they are not part of the draft.`, 409);
  const spot = r.feeder.get(id);
  if (spot) {
    if (prot.ids.has(id)) throw new UserError(`${player.discord_tag} is protected by ${spot.team}, so they cannot be drafted. Their owner decides who is protected.`, 409);
    if (inPool) await t.run('DELETE FROM draft_entries WHERE draft_id = ? AND player_id = ?', d.id, id);
    else {
      await t.run(`INSERT INTO draft_entries (draft_id, player_id, kind) VALUES (?, ?, 'optout')
        ON CONFLICT (draft_id, player_id) DO UPDATE SET kind = 'optout'`, d.id, id);
    }
  } else if (inPool) await t.run('DELETE FROM draft_entries WHERE draft_id = ? AND player_id = ?', d.id, id);
  else {
    await t.run(`INSERT INTO draft_entries (draft_id, player_id, kind) VALUES (?, ?, 'optout')
      ON CONFLICT (draft_id, player_id) DO UPDATE SET kind = 'optout'`, d.id, id);
  }
  return { ok: true, in_pool: Boolean(inPool) };
});

// A G-League team's protected players: its owner or a commissioner, five at most.
export const setProtected = (db, { teamId, playerIds, viewer, now = new Date() }) => mutate(db, async (t, d) => {
  if (d.status === 'complete') throw new UserError('That draft is over.', 409);
  const team = await t.get('SELECT id, name, league_id FROM teams WHERE id = ?', teamId);
  if (!team || team.league_id !== FEEDER_LEAGUE) throw new UserError('Only G-League teams protect players.', 404);
  if (!(await ownsTeam(t, viewer, team.id))) throw new UserError(`Only ${team.name}'s owner or a commissioner can choose who is protected.`, 403);
  if (!viewer.commissioner && !entriesOpen(d, now)) throw new UserError('The deadline to change protected players has passed. Ask a commissioner.', 409);
  const ids = [...new Set((Array.isArray(playerIds) ? playerIds : []).map(Number))];
  if (ids.length > PROTECT_MAX) throw new UserError(`A team protects ${PROTECT_MAX} players at most.`);
  const onTeam = new Set((await t.all('SELECT player_id FROM roster_slots WHERE team_id = ? AND player_id IS NOT NULL', team.id)).map(x => x.player_id));
  if (ids.some(id => !onTeam.has(id))) throw new UserError(`Every protected player has to be on ${team.name}'s roster.`);
  await t.run('DELETE FROM draft_protected WHERE draft_id = ? AND team_id = ?', d.id, team.id);
  // A player protected by a team they have since left is no longer protected by anyone.
  for (const id of ids) {
    await t.run(`INSERT INTO draft_protected (draft_id, team_id, player_id) VALUES (?, ?, ?)
      ON CONFLICT (draft_id, player_id) DO UPDATE SET team_id = excluded.team_id`, d.id, team.id, id);
  }
  await t.run('INSERT INTO draft_protected_saved (draft_id, team_id) VALUES (?, ?) ON CONFLICT (draft_id, team_id) DO UPDATE SET saved_at = now()', d.id, team.id);
  return { ok: true, protected: ids };
});

// A Premier team's wish list, best first. Private to the team's owners and captains.
export const setQueue = (db, { teamId, playerIds, viewer }) => mutate(db, async (t, d) => {
  if (d.status === 'complete') throw new UserError('That draft is over.', 409);
  const team = await t.get('SELECT id, name, league_id FROM teams WHERE id = ?', teamId);
  if (!team || team.league_id !== DRAFT_LEAGUE) throw new UserError('Team not found.', 404);
  if (!(await runsTeam(t, viewer, team.id))) throw new UserError(`Only ${team.name}'s owner or captain can change their wish list.`, 403);
  const { pool } = await poolIndex(t, d);
  const ids = [...new Set((Array.isArray(playerIds) ? playerIds : []).map(Number))].filter(id => pool.has(id)).slice(0, QUEUE_MAX);
  await t.run('DELETE FROM draft_queue WHERE draft_id = ? AND team_id = ?', d.id, team.id);
  for (const [i, id] of ids.entries()) await t.run('INSERT INTO draft_queue (draft_id, team_id, player_id, rank) VALUES (?, ?, ?, ?)', d.id, team.id, id, i + 1);
  return { ok: true, queue: ids };
});

// ---------- reading ----------

const publicDraft = (d, now) => ({
  id: d.id, name: d.name, status: d.status, starts_at: iso(d.starts_at), declare_by: iso(d.declare_by), pick_seconds: d.pick_seconds,
  rounds: d.rounds, order: orderOf(d), current_pick: d.current_pick, clock_ends_at: iso(d.clock_ends_at), clock_left_ms: d.clock_left_ms,
  rev: d.rev, entries_open: entriesOpen(d, now), completed_at: iso(d.completed_at),
});

// For the page shell (nav item, header chip). A draft still being set up is shown to commissioners only.
export async function summary(db, { commissioner = false } = {}) {
  const d = await currentDraft(db);
  if (!d || (d.status === 'setup' && !commissioner)) return null;
  return { id: d.id, name: d.name, status: d.status, starts_at: iso(d.starts_at) };
}

// Everything the draft page shows. `since`: the revision the page already has; when nothing
// changed the answer is just the clock. `viewer` may be a function that looks the viewer up: the
// page asks every 2 seconds, and an unchanged answer does not need to know who is asking.
export async function state(db, { viewer = ANON, now = new Date(), since = null } = {}) {
  await advance(db, now);
  const d = await currentDraft(db);
  const same = Boolean(d) && since !== null && since !== '' && Number(since) === d.rev;
  const unchanged = () => ({ unchanged: true, rev: d.rev, now: iso(now) });
  // A draft still being set up is hidden from everyone but commissioners, so that one asks who it is first.
  if (same && d.status !== 'setup') return unchanged();
  if (typeof viewer === 'function') viewer = await viewer();
  if (!d || (d.status === 'setup' && !viewer.commissioner)) return { draft: null, now: iso(now) };
  if (same) return unchanged();

  const index = await poolIndex(db, d);
  const { r, prot, entries, taken } = index;
  const stats = await statLines(db);
  const pool = await poolList(db, d, index, stats);
  const picks = (await db.all(`SELECT k.overall, k.round, k.pick_in_round AS pick, k.team_id, k.player_id, p.discord_tag AS tag, p.photo_version, p.positions,
      k.slot, k.from_team_id, k.passed, k.auto, k.by_name, k.made_at
    FROM draft_picks k LEFT JOIN players p ON p.id = k.player_id WHERE k.draft_id = ? ORDER BY k.overall`, d.id))
    .map(k => ({ ...k, positions: positionList(k.positions), made_at: iso(k.made_at), stats: k.player_id ? stats.get(k.player_id) ?? NO_STATS : null }));

  const order = orderOf(d), T = order.length;
  const open = id => r.open.get(id) ?? 0;
  const onClock = ['live', 'paused'].includes(d.status) && d.current_pick ? turnOf(d, d.current_pick) : null;
  const upcoming = [];
  if (T) {
    const from = onClock ? d.current_pick + 1 : d.status === 'complete' ? Infinity : 1;
    for (let n = from; n <= d.rounds * T && upcoming.length < 8; n++) if (open(order[(n - 1) % T])) upcoming.push(turnOf(d, n));
  }

  // Each G-League team's roster: who is protected, who is in the pool, who opted out.
  const feederTeams = await db.all('SELECT id, name FROM teams WHERE league_id = ? ORDER BY name', FEEDER_LEAGUE);
  const gleague = feederTeams.map(team => ({
    team_id: team.id, chosen: prot.saved.has(team.id),
    roster: r.rows.filter(x => x.team_id === team.id && x.player_id)
      .sort((a, b) => ROSTER_SLOTS.indexOf(a.slot) - ROSTER_SLOTS.indexOf(b.slot))
      .map(x => ({ player_id: x.player_id, tag: x.tag, slot: x.slot, protected: prot.ids.has(x.player_id), optout: entries.get(x.player_id) === 'optout', premier: r.premier.has(x.player_id) })),
  }));

  const owned = await ownedTeams(db, viewer);
  const mine = viewer.discordId ? await db.get('SELECT id FROM players WHERE discord_id = ?', String(viewer.discordId)) : null;
  const spot = mine ? r.feeder.get(mine.id) : null;
  const status = !mine ? null
    : taken.has(mine.id) ? 'drafted'
      : r.premier.has(mine.id) ? 'premier'
        : spot ? (prot.ids.has(mine.id) ? 'protected' : entries.get(mine.id) === 'optout' ? 'optout' : 'bench')
          : entries.get(mine.id) === 'optout' ? 'none' : 'declared';
  const runs = (await ownedTeams(db, viewer, { captains: true })).filter(id => order.includes(id));
  const draftTeams = viewer.commissioner ? order : runs;
  const queues = {};
  for (const id of runs) {
    queues[id] = (await db.all('SELECT player_id FROM draft_queue WHERE draft_id = ? AND team_id = ? ORDER BY rank', d.id, id)).map(q => q.player_id).filter(pid => index.pool.has(pid));
  }

  return {
    draft: publicDraft(d, now), now: iso(now), on_clock: onClock, upcoming, picks, pool,
    needs: Object.fromEntries(order.map(id => [id, open(id)])), gleague,
    me: {
      commissioner: Boolean(viewer.commissioner), logged_in: Boolean(viewer.discordId), player_id: mine?.id ?? null, status,
      feeder_team_id: spot?.team_id ?? null,
      teams: draftTeams,                                              // Premier teams this person may pick for (owner or captain)
      feeder_teams: viewer.commissioner ? feederTeams.map(x => x.id) : owned.filter(id => feederTeams.some(x => x.id === id)),
      queues,
    },
  };
}

// ---------- for the bot ----------

export const picksToAnnounce = (db, draftId) => db.all(`SELECT k.*, p.discord_tag AS tag, p.discord_id, p.photo_version, tm.name AS team, f.name AS from_team
  FROM draft_picks k JOIN teams tm ON tm.id = k.team_id LEFT JOIN players p ON p.id = k.player_id LEFT JOIN teams f ON f.id = k.from_team_id
  WHERE k.draft_id = ? AND NOT k.announced ORDER BY k.overall LIMIT 10`, draftId);
export const markPickAnnounced = (db, draftId, overall) => db.run('UPDATE draft_picks SET announced = true WHERE draft_id = ? AND overall = ?', draftId, overall);
// Who to tell that their team is on the clock: its owners, then its captains.
export const ownerIds = async (db, teamId) => (await db.all('SELECT discord_id FROM team_staff WHERE team_id = ? ORDER BY role DESC, discord_id', teamId)).map(x => x.discord_id);
export const statsFor = async (db, playerId) => (await statLines(db)).get(playerId) ?? NO_STATS;

// Every team's picks, for the recap when the draft ends.
export const draftClasses = db => db.all(`SELECT tm.name AS team, k.overall, k.round, p.discord_tag AS tag
  FROM draft_picks k JOIN teams tm ON tm.id = k.team_id JOIN players p ON p.id = k.player_id
  WHERE k.draft_id = (SELECT id FROM drafts ORDER BY id DESC LIMIT 1) ORDER BY tm.name, k.overall`);
