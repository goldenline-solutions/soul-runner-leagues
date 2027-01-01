// The pre-season draft: the pool, protected players, picks, the clock, undo, and the bot's posts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connectLocal } from '../src/db-local.js';
import { createApp } from '../src/app.js';
import * as draft from '../src/draft.js';
import { tick, syncPositions, pickPayload, clockPayload, commands } from '../bot/draft.js';

const BOSS = { commissioner: true, discordId: null, name: 'Boss', teams: [] };
const owner = id => ({ commissioner: false, discordId: id, name: id, teams: [] });
const T0 = new Date('2027-01-10T00:00:00Z');
const later = seconds => new Date(T0.getTime() + seconds * 1000);
const count = async (db, sql, ...p) => (await db.get(`SELECT COUNT(*)::int AS n FROM ${sql}`, ...p)).n;

// Two Premier teams in the draft: A with two open slots, B with one. One G-League team with a full
// roster of seven (g1..g5 start, g6 and g7 are the bench). Three players with no team: f1..f3.
// Everyone with no team is in the pool by themselves; most tests start with f1..f3 taken out, and
// `declare` puts them back (everyoneIn: leave them in).
async function league({ bOpen = 1, everyoneIn = false } = {}) {
  const db = await connectLocal();
  const [A, B] = await db.all("SELECT id, name FROM teams WHERE league_id = 'premier' ORDER BY name LIMIT 2");
  const [G] = await db.all("SELECT id, name FROM teams WHERE league_id = 'affiliate' ORDER BY name LIMIT 1");
  const id = {};
  const add = async tag => { id[tag] = (await db.get('INSERT INTO players (discord_tag, discord_id) VALUES (?, ?) RETURNING id', tag, `d-${tag}`)).id; return id[tag]; };
  const seat = async (team, slots, prefix) => {
    for (const [i, slot] of slots.entries()) await db.run('UPDATE roster_slots SET player_id = ? WHERE team_id = ? AND slot = ?', await add(`${prefix}${i + 1}`), team.id, slot);
  };
  // These drafts are written for rosters of seven: the 8th and 9th slots are left out.
  await db.run("DELETE FROM roster_slots WHERE slot IN ('8TH', '9TH')");
  const SLOTS = ['PG', 'SG', 'SF', 'PF', 'C', '6TH', '7TH'];
  await seat(A, SLOTS.slice(0, 5), 'a');
  await seat(B, SLOTS.slice(0, 7 - bOpen), 'b');
  await seat(G, SLOTS, 'g');
  for (const tag of ['f1', 'f2', 'f3']) await add(tag);
  await db.run(`INSERT INTO team_staff (team_id, discord_id, discord_name, role) VALUES
    (?, 'own-a', 'OwnerA', 'owner'), (?, 'own-b', 'OwnerB', 'owner'), (?, 'own-g', 'OwnerG', 'owner'), (?, 'cap-a', 'CaptainA', 'captain')`, A.id, B.id, G.id, A.id);
  await draft.createDraft(db, { order: [A.id, B.id], pick_seconds: 120, rounds: 7 }, { now: T0 });
  await draft.control(db, 'open', { now: T0 });
  if (!everyoneIn) for (const tag of ['f1', 'f2', 'f3']) await draft.setEntry(db, { viewer: BOSS, playerId: id[tag], inPool: false, now: T0 });
  const self = tag => owner(`d-${tag}`);
  const declare = (...tags) => Promise.all(tags.map(tag => draft.setEntry(db, { viewer: self(tag), inPool: true, now: T0 })));
  const pool = async () => (await draft.state(db, { now: T0 })).pool.map(p => p.tag).sort();
  const slotOf = async tag => (await db.get('SELECT rs.slot, rs.team_id FROM roster_slots rs WHERE rs.player_id = ?', id[tag])) ?? null;
  return { db, A, B, G, id, self, declare, pool, slotOf };
}

test('everyone without a team is in the pool, a new draft is 2 rounds of 3 minutes, and captains pick', async () => {
  const { db, A, B, id, self, pool } = await league({ everyoneIn: true });
  assert.deepEqual(await pool(), ['f1', 'f2', 'f3', 'g6', 'g7']);
  assert.equal((await draft.state(db, { viewer: self('f1'), now: T0 })).me.status, 'declared');
  await draft.setEntry(db, { viewer: self('f1'), inPool: false, now: T0 });
  assert.deepEqual(await pool(), ['f2', 'f3', 'g6', 'g7']);
  assert.equal((await draft.state(db, { viewer: self('f1'), now: T0 })).me.status, 'none');
  await draft.setEntry(db, { viewer: self('f1'), inPool: true, now: T0 });
  assert.deepEqual(await pool(), ['f1', 'f2', 'f3', 'g6', 'g7']);
  // A player released from a roster is in the pool at once.
  await db.run('UPDATE roster_slots SET player_id = NULL WHERE player_id = ?', id.a5);
  assert.ok((await pool()).includes('a5'));

  const fresh = await connectLocal();
  const d = await draft.createDraft(fresh, {}, { now: T0 });
  assert.deepEqual([d.rounds, d.pick_seconds], [2, 180]);

  // The captain sees the team as theirs, keeps its wish list and picks; another team's owner does not.
  const cap = owner('cap-a');
  assert.deepEqual((await draft.state(db, { viewer: cap, now: T0 })).me.teams, [A.id]);
  await draft.setQueue(db, { teamId: A.id, playerIds: [id.f2], viewer: cap });
  await assert.rejects(draft.setQueue(db, { teamId: B.id, playerIds: [id.f2], viewer: cap }), /owner or captain/);
  await draft.control(db, 'start', { now: T0 });
  await assert.rejects(draft.pick(db, { playerId: id.f1, viewer: owner('own-b'), now: T0 }), /Only their owner, their captain/);
  await draft.pick(db, { playerId: id.f1, viewer: cap, now: T0 });
  assert.equal((await db.get('SELECT team_id FROM roster_slots WHERE player_id = ?', id.f1)).team_id, A.id);
  // A captain by Discord roles (no team_staff row) counts too.
  const byRole = { ...owner('role-cap'), staffTeams: [B.id] };
  await draft.pick(db, { playerId: id.f3, viewer: byRole, now: T0 });
  assert.equal((await db.get('SELECT team_id FROM roster_slots WHERE player_id = ?', id.f3)).team_id, B.id);
});

test('the pool: free agents and unprotected G-League players, nobody else', async () => {
  const { db, G, id, self, declare, pool } = await league();
  assert.deepEqual(await pool(), ['g6', 'g7'], 'the G-League bench is in without doing anything');
  await declare('f1', 'f2');
  assert.deepEqual(await pool(), ['f1', 'f2', 'g6', 'g7']);

  // A Premier player is not part of it; a protected player cannot put themselves in.
  await assert.rejects(draft.setEntry(db, { viewer: self('a1'), inPool: true, now: T0 }), /Premier League roster/);
  await assert.rejects(draft.setEntry(db, { viewer: self('g1'), inPool: true, now: T0 }), /protected by/);
  await assert.rejects(draft.setEntry(db, { viewer: owner('nobody'), inPool: true, now: T0 }), /Claim your player profile/);

  // A bench player opts out and back in; a free agent withdraws.
  await draft.setEntry(db, { viewer: self('g6'), inPool: false, now: T0 });
  await draft.setEntry(db, { viewer: self('f2'), inPool: false, now: T0 });
  assert.deepEqual(await pool(), ['f1', 'g7']);
  await draft.setEntry(db, { viewer: self('g6'), inPool: true, now: T0 });
  assert.deepEqual(await pool(), ['f1', 'g6', 'g7']);

  // A commissioner can put anyone with no team in.
  await draft.setEntry(db, { viewer: BOSS, playerId: id.f3, inPool: true, now: T0 });
  assert.deepEqual(await pool(), ['f1', 'f3', 'g6', 'g7']);

  // What a player sees about themselves.
  const mine = async tag => (await draft.state(db, { viewer: self(tag), now: T0 })).me.status;
  assert.deepEqual([await mine('a1'), await mine('g1'), await mine('g6'), await mine('f1'), await mine('f2')], ['premier', 'protected', 'bench', 'declared', 'none']);
  const g = (await draft.state(db, { now: T0 })).gleague.find(x => x.team_id === G.id);
  assert.deepEqual(g.roster.filter(x => x.protected).map(x => x.tag), ['g1', 'g2', 'g3', 'g4', 'g5']);
  assert.equal(g.chosen, false);
});

test('the deadline closes declaring and protecting for everyone but commissioners', async () => {
  const { db, G, id, self } = await league();
  await draft.updateDraft(db, { starts_at: later(7200).toISOString(), declare_by: later(3600).toISOString() }, { now: T0 });
  await draft.setEntry(db, { viewer: self('f1'), inPool: true, now: later(60) });
  await assert.rejects(draft.setEntry(db, { viewer: self('f2'), inPool: true, now: later(3601) }), /deadline/);
  await assert.rejects(draft.setProtected(db, { teamId: G.id, playerIds: [id.g1], viewer: owner('own-g'), now: later(3601) }), /deadline/);
  await draft.setEntry(db, { viewer: BOSS, playerId: id.f2, inPool: true, now: later(3601) });
  await assert.rejects(draft.updateDraft(db, { declare_by: later(9000).toISOString() }, { now: T0 }), /before the draft starts/);
  await assert.rejects(draft.updateDraft(db, { starts_at: later(-5).toISOString() }, { now: T0 }), /in the future/);
});

test('protected players: the owner picks five, and the rest can be drafted', async () => {
  const { db, A, G, id, pool } = await league();
  const save = (ids, viewer = owner('own-g')) => draft.setProtected(db, { teamId: G.id, playerIds: ids, viewer, now: T0 });
  await save([id.g1, id.g2, id.g3, id.g4, id.g6]);
  assert.deepEqual(await pool(), ['g5', 'g7'], 'g6 is kept now, g5 is not');
  await assert.rejects(save([id.g1, id.g2, id.g3, id.g4, id.g5, id.g6]), /5 players at most/);
  await assert.rejects(save([id.a1]), /has to be on/);
  await assert.rejects(save([id.g1], owner('own-a')), /owner or a commissioner/);
  await assert.rejects(draft.setProtected(db, { teamId: A.id, playerIds: [], viewer: BOSS, now: T0 }), /Only G-League teams/);
  // A saved list shorter than five protects only those.
  await save([id.g1], BOSS);
  assert.deepEqual(await pool(), ['g2', 'g3', 'g4', 'g5', 'g6', 'g7']);
});

test('picking: the same order every round, only the owner on the clock, and rosters change', async () => {
  const { db, A, B, G, id, declare, slotOf } = await league();
  await declare('f1', 'f2');
  await assert.rejects(draft.pick(db, { playerId: id.g7, viewer: owner('own-a'), now: T0 }), /not live/);
  await draft.control(db, 'start', { now: T0 });

  let s = await draft.state(db, { now: T0 });
  assert.equal(s.draft.status, 'live');
  assert.deepEqual(s.on_clock, { overall: 1, round: 1, pick: 1, team_id: A.id });
  assert.equal(s.draft.clock_ends_at, later(120).toISOString());
  assert.deepEqual(s.needs, { [A.id]: 2, [B.id]: 1 });

  // The wrong owner, a stranger and a player not in the pool are all refused.
  await assert.rejects(draft.pick(db, { playerId: id.g7, viewer: owner('own-b'), now: T0 }), /on the clock\. Only their owner/);
  await assert.rejects(draft.pick(db, { playerId: id.g7, viewer: owner('stranger'), now: T0 }), /Only their owner/);
  await assert.rejects(draft.pick(db, { playerId: id.g1, viewer: owner('own-a'), now: T0 }), /not in the draft pool/);
  await assert.rejects(draft.pick(db, { playerId: id.f3, viewer: owner('own-a'), now: T0 }), /not in the draft pool/);
  await assert.rejects(draft.pick(db, { playerId: id.g7, teamId: B.id, viewer: BOSS, now: T0 }), /not on the clock/);

  // A takes a G-League bench player: he leaves his G-League team and joins A.
  await draft.pick(db, { playerId: id.g7, viewer: owner('own-a'), now: later(10) });
  assert.deepEqual(await slotOf('g7'), { slot: '6TH', team_id: A.id });
  assert.equal(await count(db, 'roster_slots WHERE team_id = ? AND player_id IS NOT NULL', G.id), 6);
  const move = await db.get('SELECT action, from_team_id, to_team_id, source, posted FROM roster_moves ORDER BY id DESC LIMIT 1');
  assert.deepEqual(move, { action: 'move', from_team_id: G.id, to_team_id: A.id, source: 'site', posted: false });

  // B is up, with a fresh clock. A role-based owner (the Owner role with the team's role) can pick too.
  s = await draft.state(db, { now: later(10) });
  assert.deepEqual(s.on_clock, { overall: 2, round: 1, pick: 2, team_id: B.id });
  assert.equal(s.draft.clock_ends_at, later(130).toISOString());
  await db.run("UPDATE players SET free_agent = true WHERE id = ?", id.f1);
  await draft.pick(db, { playerId: id.f1, viewer: { ...owner('someone'), teams: [B.id] }, now: later(20) });
  assert.deepEqual(await slotOf('f1'), { slot: '7TH', team_id: B.id });
  assert.equal((await db.get('SELECT free_agent FROM players WHERE id = ?', id.f1)).free_agent, false);

  // Round 2 starts with A again; B is full, and once A is full too the draft is over.
  s = await draft.state(db, { now: later(20) });
  assert.deepEqual(s.on_clock, { overall: 3, round: 2, pick: 1, team_id: A.id });
  await draft.pick(db, { playerId: id.f2, viewer: BOSS, now: later(30) });
  s = await draft.state(db, { now: later(30) });
  assert.equal(s.draft.status, 'complete');
  assert.deepEqual(s.picks.map(k => [k.overall, k.round, k.pick, k.team_id, k.tag]), [[1, 1, 1, A.id, 'g7'], [2, 1, 2, B.id, 'f1'], [3, 2, 1, A.id, 'f2']]);
  assert.deepEqual(s.pool.map(p => p.tag), ['g6'], 'nobody took g6');
  await assert.rejects(draft.pick(db, { playerId: id.g6, viewer: BOSS, now: later(40) }), /not live/);
});

test('a full roster is skipped, and a round with no pick ends the draft', async () => {
  const { db, A, B, id } = await league({ bOpen: 0 });
  await draft.control(db, 'start', { now: T0 });
  await draft.pick(db, { playerId: id.g6, viewer: owner('own-a'), now: T0 });
  let s = await draft.state(db, { now: T0 });
  // B's turn went by without a word, and A is on the clock again.
  assert.deepEqual(s.on_clock, { overall: 3, round: 2, pick: 1, team_id: A.id });
  assert.deepEqual(s.picks.map(k => [k.overall, k.team_id, k.passed]), [[1, A.id, null], [2, B.id, 'full']]);
  assert.deepEqual(s.upcoming.map(u => u.team_id), [A.id, A.id, A.id, A.id, A.id], 'only teams with room are coming up');
  await draft.pass(db, { viewer: owner('own-a'), now: T0 });
  s = await draft.state(db, { now: T0 });
  assert.equal(s.draft.status, 'complete');
  assert.deepEqual(s.picks.slice(2).map(k => k.passed), ['pass'], 'two turns in a row with no pick: one whole round');
});

test('the clock: wish list first, then best available; pause, resume and more time', async () => {
  const { db, A, B, id, declare } = await league();
  await declare('f1', 'f2');
  // g6 has scored; nobody else in the pool has played.
  const series = await db.get("SELECT id, home_team_id FROM series WHERE league_id = 'affiliate' ORDER BY id LIMIT 1");
  const game = await db.get('INSERT INTO games (series_id, game_number, home_score, away_score) VALUES (?, 1, 60, 50) RETURNING id', series.id);
  await db.run('INSERT INTO box_scores (game_id, player_id, team_id, pts, reb, ast) VALUES (?, ?, ?, 31, 7, 4)', game.id, id.g6, series.home_team_id);
  assert.deepEqual((await draft.state(db, { now: T0 })).pool.map(p => [p.tag, p.stats.ppg]).slice(0, 2), [['g6', 31], ['f1', 0]]);

  // A's wish list: f3 (not in the pool, dropped), then f2.
  await assert.rejects(draft.setQueue(db, { teamId: A.id, playerIds: [id.f2], viewer: owner('own-b') }), /Only .* owner/);
  await draft.setQueue(db, { teamId: A.id, playerIds: [id.f3, id.f2, id.g7], viewer: owner('own-a') });
  assert.deepEqual((await draft.state(db, { viewer: owner('own-a'), now: T0 })).me.queues, { [A.id]: [id.f2, id.g7] });
  assert.deepEqual((await draft.state(db, { viewer: owner('own-b'), now: T0 })).me.queues, { [B.id]: [] }, 'a wish list is private');

  await draft.control(db, 'start', { now: T0 });
  assert.equal(await draft.advance(db, later(119)), false, 'nothing happens while the clock runs');
  assert.equal(await draft.advance(db, later(121)), true);
  let s = await draft.state(db, { now: later(121) });
  assert.deepEqual(s.picks.map(k => [k.tag, k.auto]), [['f2', 'queue']]);
  assert.equal(s.draft.clock_ends_at, later(241).toISOString(), 'the next clock starts when the late pick was made');

  // Paused: the clock stops; resumed: what was left comes back; +30 seconds adds to it.
  await draft.control(db, 'pause', { now: later(141) });
  assert.equal(await draft.advance(db, later(5000)), false);
  s = await draft.state(db, { now: later(5000) });
  assert.deepEqual([s.draft.status, s.draft.clock_left_ms, s.on_clock.team_id], ['paused', 100_000, B.id]);
  await assert.rejects(draft.pick(db, { playerId: id.g6, viewer: owner('own-b'), now: later(5000) }), /paused/);
  await draft.control(db, 'addtime', { now: later(5000) });
  await draft.control(db, 'resume', { now: later(5000) });
  assert.equal((await draft.state(db, { now: later(5000) })).draft.clock_ends_at, later(5130).toISOString());

  // B has no wish list: best available (g6, by points per game).
  assert.equal(await draft.advance(db, later(5131)), true);
  s = await draft.state(db, { now: later(5131) });
  assert.deepEqual(s.picks.map(k => [k.tag, k.auto]), [['f2', 'queue'], ['g6', 'best']]);
  // Left alone for an hour, it makes one late pick per look, not all of them at once.
  assert.equal(await draft.advance(db, later(9000)), true);
  assert.equal((await draft.state(db, { now: later(9000) })).picks.length, 3);
});

test('the draft starts by itself at its start time', async () => {
  const { db, A } = await league();
  await draft.updateDraft(db, { starts_at: later(600).toISOString() }, { now: T0 });
  assert.equal((await draft.state(db, { now: later(599) })).draft.status, 'open');
  const s = await draft.state(db, { now: later(601) });
  assert.equal(s.draft.status, 'live');
  assert.equal(s.on_clock.team_id, A.id);
  // The order is locked once it is live.
  await assert.rejects(draft.updateDraft(db, { order: [A.id] }), /cannot change once the draft has started/);
});

test('undo puts the player back and the team on the clock again', async () => {
  const { db, A, G, id, declare, slotOf } = await league();
  await declare('f1');
  await db.run('UPDATE players SET free_agent = true WHERE id = ?', id.f1);
  await draft.control(db, 'start', { now: T0 });
  await draft.pick(db, { playerId: id.g7, viewer: owner('own-a'), now: T0 });
  await draft.control(db, 'undo', { now: later(50), viewer: BOSS });
  assert.deepEqual(await slotOf('g7'), { slot: '7TH', team_id: G.id });
  let s = await draft.state(db, { now: later(50) });
  assert.deepEqual([s.picks.length, s.on_clock.overall, s.on_clock.team_id, s.draft.clock_ends_at], [0, 1, A.id, later(170).toISOString()]);
  assert.ok(s.pool.some(p => p.tag === 'g7'));

  // A free agent goes back to being a free agent.
  await draft.pick(db, { playerId: id.f1, viewer: owner('own-a'), now: later(60) });
  await draft.control(db, 'undo', { now: later(70), viewer: BOSS });
  assert.equal(await slotOf('f1'), null);
  assert.equal((await db.get('SELECT free_agent FROM players WHERE id = ?', id.f1)).free_agent, true);
  s = await draft.state(db, { now: later(70) });
  assert.ok(s.pool.some(p => p.tag === 'f1'));
  await draft.control(db, 'undo', { now: later(70), viewer: BOSS }).then(() => assert.fail('nothing left to undo'), err => assert.match(err.message, /no pick to undo/));
});

test('the site: off without DRAFT=1, hidden while being set up, and owners pick through the API', async () => {
  const { db, A, id } = await league();
  await draft.control(db, 'hide', { now: T0 });
  const user = async discordId => (await db.get('INSERT INTO users (discord_id, discord_name) VALUES (?, ?) RETURNING id', discordId, discordId)).id;
  const users = { ownerA: await user('own-a'), ownerB: await user('own-b') };
  const start = async env => {
    const app = createApp({ db, env: { ADMIN_PASSWORD: 'pw', SESSION_SECRET: 's', ...env } });
    const server = createServer(app.handle);
    await new Promise(r => server.listen(0, r));
    const call = async (method, path, who, body) => {
      const cookie = who === 'admin' ? app.auth.sessionCookie().split(';')[0] : who ? app.auth.userCookie(users[who]).split(';')[0] : '';
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method, headers: { Cookie: cookie, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      });
      return { status: res.status, json: await res.json() };
    };
    return { call, close: () => server.close() };
  };

  const off = await start({});
  assert.equal((await off.call('GET', '/api/draft')).status, 404);
  const boot = (await off.call('GET', '/api/bootstrap')).json;
  assert.deepEqual([boot.me.draft, boot.draft], [false, null]);
  off.close();

  const on = await start({ DRAFT: '1' });
  try {
    // Still being set up: the public sees nothing, the commissioner sees it.
    assert.equal((await on.call('GET', '/api/draft')).json.draft, null);
    const hidden = (await on.call('GET', '/api/draft', 'admin')).json.draft.rev;
    assert.deepEqual(Object.keys((await on.call('GET', `/api/draft?rev=${hidden}`, 'ownerA')).json).sort(), ['draft', 'now'], 'not even that it is unchanged');
    assert.equal((await on.call('GET', `/api/draft?rev=${hidden}`, 'admin')).json.unchanged, true);
    assert.equal((await on.call('GET', '/api/bootstrap')).json.draft, null);
    assert.equal((await on.call('GET', '/api/draft', 'admin')).json.draft.status, 'setup');
    assert.equal((await on.call('POST', '/api/admin/draft/open', 'ownerA')).status, 401);
    assert.equal((await on.call('POST', '/api/admin/draft/open', 'admin')).status, 200);
    assert.equal((await on.call('GET', '/api/bootstrap')).json.draft.status, 'open');

    assert.equal((await on.call('POST', '/api/admin/draft/start', 'admin')).status, 200);
    const s = (await on.call('GET', '/api/draft', 'ownerA')).json;
    assert.deepEqual([s.draft.status, s.on_clock.team_id, s.me.teams], ['live', A.id, [A.id]]);
    // Nothing changed since that revision: the short answer.
    assert.deepEqual(Object.keys((await on.call('GET', `/api/draft?rev=${s.draft.rev}`, 'ownerA')).json).sort(), ['now', 'rev', 'unchanged']);

    assert.equal((await on.call('POST', '/api/draft/pick', null, { player_id: id.g7 })).status, 403);
    assert.equal((await on.call('POST', '/api/draft/pick', 'ownerB', { player_id: id.g7 })).status, 403);
    assert.equal((await on.call('POST', '/api/draft/pick', 'ownerA', { player_id: id.g7 })).status, 200);
    const after = (await on.call('GET', `/api/draft?rev=${s.draft.rev}`)).json;
    assert.deepEqual(after.picks.map(k => k.tag), ['g7']);
    assert.equal((await on.call('DELETE', '/api/admin/draft', 'admin')).status, 200);
    assert.equal((await on.call('GET', '/api/draft')).json.draft, null);
  } finally {
    on.close();
  }
});

// A Discord client that remembers what was sent, per channel.
function fakeClient() {
  const sent = [];
  return { sent, channels: { fetch: async id => ({ send: async payload => { sent.push({ channel: id, payload }); return { id: `m${sent.length}` }; } }) } };
}
const textOf = m => m.payload.content ?? `${m.payload.embeds[0].title}\n${m.payload.embeds[0].description}`;

test('positions: the bot saves Discord position roles, and the page shows them', async () => {
  const { db, declare } = await league();
  await declare('f1');
  const member = (tag, ...roles) => ({ user: { id: `d-${tag}` }, roles: { cache: new Map(roles.map(name => [name, { name }])) } });
  const members = [member('f1', 'sg', 'PG', 'Free Agent'), member('g6', 'C'), member('g7', 'Member')];
  const guild = { members: { list: async () => new Map(members.map(m => [m.user.id, m])) } };
  const client = { guilds: { cache: new Map([['g', guild]]) } };
  const rev = (await draft.currentDraft(db)).rev;

  assert.equal(await syncPositions(client, { db, guildId: 'g' }), 2);
  const pool = (await draft.state(db, { now: T0 })).pool;
  const plays = tag => pool.find(p => p.tag === tag).positions;
  assert.deepEqual(plays('f1'), ['PG', 'SG'], 'in court order, whatever the role is called');
  assert.deepEqual(plays('g6'), ['C']);
  assert.deepEqual(plays('g7'), []);
  assert.ok((await draft.currentDraft(db)).rev > rev, 'open draft pages reload');

  // Nothing changed: nothing is written. A role taken away clears the position.
  assert.equal(await syncPositions(client, { db, guildId: 'g' }), 0);
  members[1] = member('g6');
  assert.equal(await syncPositions(client, { db, guildId: 'g' }), 1);
  assert.deepEqual((await draft.state(db, { now: T0 })).pool.find(p => p.tag === 'g6').positions, []);
});

test('the bot: announces the draft, every pick, who is on the clock, and the recap', async () => {
  const { db, A, B, id, declare } = await league();
  await declare('f1', 'f2');
  await draft.updateDraft(db, { starts_at: later(7200).toISOString() }, { now: T0 });
  const client = fakeClient();
  const ctx = { db, siteUrl: 'https://league.test/', draftChannelId: 'draft-room' };

  await tick(client, ctx, later(1));
  await tick(client, ctx, later(2));
  assert.equal(client.sent.length, 1, 'the announcement is posted once');
  assert.match(textOf(client.sent[0]), /Premier League Draft[\s\S]*Starts <t:\d+:F>/);
  assert.equal(client.sent[0].channel, 'draft-room');

  await tick(client, ctx, later(3601)); // under an hour to go
  assert.match(textOf(client.sent[1]), /starts <t:\d+:R>.*https:\/\/league\.test\/#draft/);

  await tick(client, ctx, later(7201)); // the start time: the tick itself starts the draft
  assert.equal((await draft.currentDraft(db)).status, 'live');
  assert.match(textOf(client.sent[2]), /is live/);
  assert.match(textOf(client.sent[3]), new RegExp(`<@own-a> <@cap-a> \\*\\*${A.name}\\*\\* are on the clock: pick #1 \\(round 1, pick 1\\)`));
  assert.deepEqual(client.sent[3].payload.allowedMentions, { users: ['own-a', 'cap-a'], roles: [] });
  await tick(client, ctx, later(7202));
  assert.equal(client.sent.length, 4, 'an owner is pinged once per pick');

  await draft.pick(db, { playerId: id.g7, viewer: owner('own-a'), now: later(7210) });
  await tick(client, ctx, later(7211));
  assert.match(textOf(client.sent[4]), new RegExp(`#1 overall[\\s\\S]*1st pick\\*\\*, \\*\\*${A.name}\\*\\* select\\n# g7 \\(<@d-g7>\\)`));
  assert.match(client.sent[4].payload.embeds[0].footer.text, /G-League\) · Picked by own-a/);
  assert.match(textOf(client.sent[5]), new RegExp(`<@own-b> \\*\\*${B.name}\\*\\* are on the clock: pick #2`));

  // A pick taken back is said out loud, and the owner is pinged again.
  await draft.control(db, 'undo', { now: later(7220), viewer: BOSS });
  await tick(client, ctx, later(7221));
  assert.match(textOf(client.sent[6]), /Pick 1 was taken back by a commissioner/);
  assert.match(textOf(client.sent[7]), /<@own-a>.*pick #1/);

  // The clock runs out twice, then A fills up: three picks and the recap.
  await tick(client, ctx, later(7400));
  await tick(client, ctx, later(7600));
  await draft.pick(db, { playerId: (await draft.state(db, { now: later(7601) })).pool[0].player_id, viewer: BOSS, now: later(7601) });
  await tick(client, ctx, later(7602));
  const all = client.sent.map(textOf);
  assert.equal(all.filter(t => /select\n#/.test(t)).length, 4);
  assert.match(client.sent.find(m => /best player available/.test(m.payload.embeds?.[0]?.footer?.text ?? '')).payload.embeds[0].title, /#1 overall/);
  const recap = client.sent.at(-1).payload.embeds[0];
  assert.match(recap.title, /that's a wrap/);
  assert.deepEqual(recap.fields.map(f => f.name).sort(), [A.name, B.name].sort());
  await tick(client, ctx, later(7700));
  assert.equal(client.sent.at(-1).payload.embeds[0], recap, 'nothing more after the recap');
});

test('bot messages: a pass, an auto pick from the wish list, a role ping, and the commands', () => {
  assert.equal(pickPayload({ passed: 'pass', team: 'Brazil', overall: 4, round: 1 }).content, '**Brazil** pass on pick 4 (round 1).');
  const auto = pickPayload({ overall: 12, round: 1, pick_in_round: 12, team: 'USA', tag: 'Ace_1', discord_id: null, auto: 'queue', player_id: 9, photo_version: 2 },
    { stats: { gp: 3, ppg: 20.3, rpg: 5, apg: 7.7 }, siteUrl: 'https://league.test' });
  assert.match(auto.embeds[0].description, /12th pick\*\*, \*\*USA\*\* select\n# Ace\\_1\n20\.3 PTS · 5 REB · 7\.7 AST in 3 games/);
  assert.equal(auto.embeds[0].footer.text, 'Free agent · Clock ran out: taken from their wish list');
  assert.equal(auto.embeds[0].thumbnail.url, 'https://league.test/api/players/9/photo?v=2');
  const ping = clockPayload({ overall: 2, round: 1, pick: 2 }, { team: 'USA', endsAt: T0, roleId: 'r1' });
  assert.match(ping.content, /^⏱️ <@&r1> \*\*USA\*\* are on the clock/);
  assert.deepEqual(ping.allowedMentions, { users: [], roles: ['r1'] });
  assert.deepEqual(commands[0].options.map(o => o.name), ['status', 'setup']);
});
