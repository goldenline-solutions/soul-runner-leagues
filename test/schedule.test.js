import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connectLocal } from '../src/db-local.js';
import { createApp } from '../src/app.js';
import { saveGame } from '../src/league.js';
import * as schedule from '../src/schedule.js';
import * as gameday from '../src/gameday.js';
import { zoned, zonedToUtc, parseWhen, formatWhen, addDays } from '../src/tz.js';
import bot, { channels, requestPayload, announceRequests, postPreviews, postReminders, postNudge, nudgeMessages, handle, commands } from '../bot/schedule.js';

const TZ = 'America/New_York';
const HOUR = 3600e3;
const COMMISSIONER = { commissioner: true, name: 'Boss' };
const count = async (db, sql, ...p) => (await db.get(`SELECT COUNT(*)::int AS n FROM ${sql}`, ...p)).n;

// A weekly grid: the given days (0 = Sunday) from one hour up to (not including) another.
const week = (days, from, to) => Array.from({ length: 168 }, (_, i) => (days.includes(Math.floor(i / 24)) && i % 24 >= from && i % 24 < to ? '1' : '0')).join('');

// A fresh league with one Premier matchup whose weekend is ahead of `now` (the Wednesday before),
// five players on each roster, and an owner or captain for each team.
async function league() {
  const db = await connectLocal();
  const s = await db.get(`SELECT s.*, w.start_date FROM series s JOIN weeks w ON w.id = s.week_id
    WHERE s.league_id = 'premier' AND w.number = 5 ORDER BY s.id LIMIT 1`);
  const now = new Date(zonedToUtc(addDays(s.start_date, -2), 12, 0, TZ));
  const roster = async (teamId, prefix) => {
    const ids = [];
    for (const [i, slot] of ['PG', 'SG', 'SF', 'PF', 'C'].entries()) {
      const p = await db.get('INSERT INTO players (discord_tag, discord_id) VALUES (?, ?) RETURNING id', `${prefix}${i + 1}`, `d-${prefix}${i + 1}`);
      await db.run('UPDATE roster_slots SET player_id = ? WHERE team_id = ? AND slot = ?', p.id, teamId, slot);
      ids.push(p.id);
    }
    return ids;
  };
  const home = await roster(s.home_team_id, 'H'), away = await roster(s.away_team_id, 'A');
  await db.run("INSERT INTO team_staff (team_id, discord_id, discord_name, role) VALUES (?, 'own-h', 'HomeOwner', 'owner'), (?, 'cap-a', 'AwayCaptain', 'captain')", s.home_team_id, s.away_team_id);
  const owner = { commissioner: false, discordId: 'own-h', name: 'HomeOwner', teams: [] };
  const captain = { commissioner: false, discordId: 'cap-a', name: 'AwayCaptain', teams: [] };
  const fill = (ids, weekly, tz = TZ) => Promise.all(ids.map(id => schedule.saveAvailability(db, id, COMMISSIONER, { tz, weekly, overrides: [] }, now)));
  const at = (dayOffset, hour) => zonedToUtc(addDays(s.start_date, dayOffset), hour, 0, TZ); // 0 = the Friday
  return { db, s, now, home, away, owner, captain, fill, at };
}

test('time zones: wall clock both ways, daylight saving, and typed times', () => {
  assert.equal(zonedToUtc('2026-12-05', 20, 0, TZ).toISOString(), '2026-12-06T01:00:00.000Z'); // EST
  assert.equal(zonedToUtc('2026-07-04', 20, 0, TZ).toISOString(), '2026-07-05T00:00:00.000Z'); // EDT
  assert.deepEqual(zoned(new Date('2026-12-06T01:30:00Z'), TZ), { day: '2026-12-05', dow: 6, hour: 20, minute: 30 });
  assert.equal(zoned(new Date('2026-12-06T05:00:00Z'), TZ).hour, 0, 'midnight is hour 0, not 24');
  assert.equal(zonedToUtc('2026-12-05', 20, 30, 'Asia/Kolkata').toISOString(), '2026-12-05T15:00:00.000Z');

  const now = new Date('2026-12-02T17:00:00Z'); // Wednesday noon in New York
  const read = s => parseWhen(s, TZ, now)?.toISOString() ?? null;
  assert.equal(read('sat 8pm'), '2026-12-06T01:00:00.000Z');
  assert.equal(read('Saturday at 8:30 PM'), '2026-12-06T01:30:00.000Z');
  assert.equal(read('saturday 8'), '2026-12-06T01:00:00.000Z', 'a bare hour means the evening');
  assert.equal(read('tomorrow 21:15'), '2026-12-04T02:15:00.000Z');
  assert.equal(read('12/6 9pm'), '2026-12-07T02:00:00.000Z');
  assert.equal(read('dec 6 9pm'), '2026-12-07T02:00:00.000Z');
  assert.equal(read('2026-12-06 21:00'), '2026-12-07T02:00:00.000Z');
  assert.equal(read('9pm'), '2026-12-03T02:00:00.000Z', 'today, since 9 pm is still ahead');
  assert.equal(read('11am'), '2026-12-03T16:00:00.000Z', 'tomorrow, since 11 am has passed');
  assert.equal(read('wed 11am'), '2026-12-09T16:00:00.000Z', 'a weekday whose time has passed means next week');
  assert.equal(read('1/5 8pm'), '2027-01-06T01:00:00.000Z', 'a date behind us means next year');
  assert.equal(read('2026-12-06T02:00:00Z'), '2026-12-06T02:00:00.000Z');
  for (const bad of ['', 'soon', 'sat', 'sat 25pm', '13/45 8pm', 'feb 30 8pm']) assert.equal(read(bad), null, bad);
  assert.match(formatWhen('2026-12-06T01:00:00Z', TZ), /Sat, Dec 5, 8:00 PM EST/);
});

test('availability: only your own profile, validated, and old exceptions dropped', async () => {
  const { db, home, now } = await league();
  const me = { commissioner: false, discordId: 'd-H1', name: 'H1' };
  const body = { tz: TZ, weekly: week([5, 6], 19, 23), overrides: [{ day: '2020-01-01', hours: '0'.repeat(24) }, { day: '2030-01-01', hours: '0'.repeat(24) }] };
  const saved = await schedule.saveAvailability(db, home[0], me, body, now);
  assert.equal(saved.weekly, body.weekly);
  assert.deepEqual(saved.overrides, [{ day: '2030-01-01', hours: '0'.repeat(24) }]);
  await assert.rejects(schedule.saveAvailability(db, home[1], me, body, now), /your own availability/);
  await assert.rejects(schedule.getAvailability(db, home[1], me), /your own availability/);
  await assert.rejects(schedule.saveAvailability(db, home[0], me, { ...body, tz: 'Mars/Phobos' }, now), /time zone/);
  await assert.rejects(schedule.saveAvailability(db, home[0], me, { ...body, weekly: '1' }, now), /weekly/);
  await assert.rejects(schedule.saveAvailability(db, home[0], me, { ...body, overrides: [{ day: '2030-02-30', hours: '0'.repeat(24) }] }, now), /exceptions/);
  assert.equal((await schedule.getAvailability(db, home[1], COMMISSIONER)).weekly, null);
});

test('best times: counts players free for the whole game, across time zones and exceptions', async () => {
  const { db, s, now, home, away, fill, at } = await league();
  await fill(home, week([5, 6], 19, 23));                                  // Fri and Sat, 7 to 11 pm Eastern
  await fill(away.slice(0, 4), week([6], 17, 20), 'America/Los_Angeles');  // Sat 5 to 8 pm Pacific = 8 to 11 pm Eastern
  // The fifth away player is free all weekend, except the Saturday itself.
  await schedule.saveAvailability(db, away[4], COMMISSIONER, { tz: TZ, weekly: week([5, 6, 0], 0, 24), overrides: [{ day: addDays(s.start_date, 1), hours: '0'.repeat(24) }] }, now);

  const rec = await schedule.recommendedTimes(db, s.id, { tz: TZ, now });
  assert.equal(rec.window.weekend, true);
  assert.deepEqual([rec.home.roster, rec.home.submitted, rec.away.submitted], [5, 5, 5]);
  const best = rec.times[0];
  assert.equal(best.at, at(1, 20).toISOString(), 'Saturday 8 pm Eastern: the only start all of one side and most of the other can play');
  assert.deepEqual([best.home, best.away, best.full], [5, 4, false]);
  assert.ok(rec.times.every((t, i) => rec.times.every((u, j) => i === j || Math.abs(new Date(t.at) - new Date(u.at)) >= 2 * HOUR)), 'picks are at least two hours apart');

  // 10 pm starts run past 11, when the home players stop: nobody on that side counts.
  const data = await schedule.seriesSlots(db, s, { tz: TZ, now });
  const slot = h => data.slots.find(x => x.at === at(1, h).toISOString());
  assert.equal(slot(22).home.yes, 0);
  assert.equal(slot(21).home.yes, 5);
  assert.deepEqual(slot(20).away.out, ['A5'], 'the exception takes A5 out on Saturday');
  assert.equal(data.slots.find(x => x.at === at(0, 20).toISOString()).away.yes, 1, 'on Friday only A5 is free');

  // Another game of one of the teams at that hour takes the slot away.
  const other = await db.get('SELECT id FROM series WHERE id <> ? AND (home_team_id = ? OR away_team_id = ?) LIMIT 1', s.id, s.home_team_id, s.home_team_id);
  await schedule.setSeriesTime(db, other.id, at(1, 19));
  assert.ok(!(await schedule.recommendedTimes(db, s.id, { tz: TZ, now })).times.some(t => t.at === at(1, 20).toISOString()));

  // A weekend already gone: the window becomes the next seven days.
  const late = new Date(at(10, 12));
  assert.equal(schedule.seriesWindow(s, TZ, late).weekend, false);
});

test('requests: ask, replace, deny, suggest another time, accept', async () => {
  const { db, s, now, owner, captain, at } = await league();
  const stranger = { commissioner: false, discordId: 'nobody', name: 'Nobody', teams: [] };
  const ask = (actor, when, extra = {}) => schedule.createRequest(db, { seriesId: s.id, at: when, actor, now, ...extra });

  await assert.rejects(ask(stranger, at(1, 20)), /owners and captains of these two teams/);
  await assert.rejects(ask(COMMISSIONER, at(1, 20)), /which team/);
  await assert.rejects(ask(owner, new Date(now.getTime() - HOUR)), /already passed/);
  await assert.rejects(ask(owner, 'whenever'), /date and time/);

  const first = await ask(owner, at(1, 20), { message: '  see you   there ' });
  assert.deepEqual([first.from_team_id, first.to_team_id, first.status, first.message, first.created_by_name], [s.home_team_id, s.away_team_id, 'pending', 'see you there', 'HomeOwner']);
  // The asked team cannot ask for the very same time, and the asker cannot answer its own request.
  await assert.rejects(ask(captain, at(1, 20)), /Accept their request/);
  await assert.rejects(schedule.respondRequest(db, { requestId: first.id, action: 'accept', actor: owner, now }), /owners and captains can answer/);
  await assert.rejects(schedule.respondRequest(db, { requestId: first.id, action: 'cancel', actor: captain, now }), /team that asked/);

  // A second request from the same team replaces the first.
  const second = await ask(owner, at(1, 21));
  assert.equal((await schedule.getRequest(db, first.id)).status, 'superseded');
  const denied = await schedule.respondRequest(db, { requestId: second.id, action: 'deny', actor: captain, note: 'work', now });
  assert.deepEqual([denied.status, denied.response_note, denied.responded_by_name], ['denied', 'work', 'AwayCaptain']);
  await assert.rejects(schedule.respondRequest(db, { requestId: second.id, action: 'accept', actor: captain, now }), /no longer open/);

  // Suggest another time: closes theirs, opens one going the other way.
  const third = await ask(owner, at(0, 20));
  await assert.rejects(schedule.counterRequest(db, { requestId: third.id, at: at(0, 20), actor: captain, now }), /Accept it instead/);
  const counter = await schedule.counterRequest(db, { requestId: third.id, at: at(2, 18), actor: captain, now });
  assert.equal((await schedule.getRequest(db, third.id)).status, 'countered');
  assert.deepEqual([counter.from_team_id, counter.to_team_id, counter.counter_of], [s.away_team_id, s.home_team_id, third.id]);

  // Both teams may have a request open; accepting one sets the time and closes the other.
  const mine = await ask(owner, at(1, 19));
  const done = await schedule.respondRequest(db, { requestId: counter.id, action: 'accept', actor: owner, now });
  assert.equal(done.status, 'accepted');
  assert.equal(new Date((await schedule.getSeries(db, s.id)).scheduled_at).toISOString(), at(2, 18).toISOString());
  assert.equal((await schedule.getRequest(db, mine.id)).status, 'superseded');
  await assert.rejects(ask(owner, at(2, 18)), /already set for that time/);

  // Asking to move a game that is set is allowed; a commissioner can speak for either side.
  const move = await ask(COMMISSIONER, at(1, 20), { teamId: s.away_team_id });
  assert.equal(move.from_team_id, s.away_team_id);
  await schedule.respondRequest(db, { requestId: move.id, action: 'cancel', actor: captain, now });
  assert.equal(new Date((await schedule.getSeries(db, s.id)).scheduled_at).toISOString(), at(2, 18).toISOString(), 'a cancelled request changes nothing');
});

test('requests: clashes, expiry, played matchups, and role-based staff', async () => {
  const { db, s, now, owner, captain, at } = await league();
  // The home team already plays someone else on Saturday at 8.
  const other = await db.get('SELECT id FROM series WHERE id <> ? AND (home_team_id = ? OR away_team_id = ?) LIMIT 1', s.id, s.home_team_id, s.home_team_id);
  await schedule.setSeriesTime(db, other.id, at(1, 20));
  await assert.rejects(schedule.createRequest(db, { seriesId: s.id, at: at(1, 21), actor: owner, now }), /overlaps/);
  const ok = await schedule.createRequest(db, { seriesId: s.id, at: at(1, 22), actor: owner, now });

  // The time comes and goes with no answer.
  const later = new Date(at(1, 23));
  await assert.rejects(schedule.respondRequest(db, { requestId: ok.id, action: 'accept', actor: captain, now: later }), /expired/);
  assert.equal((await schedule.getRequest(db, ok.id)).status, 'expired');
  const open = await schedule.createRequest(db, { seriesId: s.id, at: at(2, 20), actor: owner, now });
  await schedule.expireRequests(db, new Date(at(3, 0)));
  assert.equal((await schedule.getRequest(db, open.id)).status, 'expired');

  // Someone holding the Captain role and the team's role, with no team_staff row.
  const byRole = { commissioner: false, discordId: 'role-cap', name: 'RoleCaptain', teams: [s.away_team_id] };
  const r = await schedule.createRequest(db, { seriesId: s.id, at: at(2, 19), actor: byRole, now });
  assert.equal(r.from_team_id, s.away_team_id);
  assert.deepEqual(await schedule.schedulingTeams(db, byRole), [s.away_team_id]);
  assert.deepEqual(await schedule.schedulingTeams(db, owner), [s.home_team_id]);

  // A matchup that has been played out takes no more requests.
  await saveGame(db, { series_id: s.id, game_number: 1, home_score: 50, away_score: 40 });
  await saveGame(db, { series_id: s.id, game_number: 2, home_score: 50, away_score: 40 });
  await assert.rejects(schedule.createRequest(db, { seriesId: s.id, at: at(2, 21), actor: owner, now }), /already been played/);
});

test('team scheduling page: own players are named, the other side is only counted', async () => {
  const { db, s, now, home, away, owner, captain, fill, at } = await league();
  await fill(home.slice(0, 3), week([6], 19, 23));
  await fill(away, week([6], 19, 23));
  await schedule.createRequest(db, { seriesId: s.id, at: at(1, 20), actor: captain, now });
  await assert.rejects(schedule.teamScheduling(db, s.home_team_id, captain, { tz: TZ, now }), /owners and captains/);

  const page = await schedule.teamScheduling(db, s.home_team_id, owner, { tz: TZ, now });
  assert.deepEqual(page.players.map(p => [p.tag, p.submitted]), [['H1', true], ['H2', true], ['H3', true], ['H4', false], ['H5', false]]);
  const m = page.matchups.find(x => x.series_id === s.id);
  assert.deepEqual([m.opponent_id, m.mine, m.theirs], [s.away_team_id, { roster: 5, submitted: 3 }, { roster: 5, submitted: 5 }]);
  assert.deepEqual(m.recommended[0], { at: at(1, 19).toISOString(), mine: 3, theirs: 5, full: false });
  assert.equal(m.requests[0].status, 'pending');
  const text = JSON.stringify(page);
  assert.ok(!/"A\d"/.test(text), 'no player of the other team is named');
  assert.ok(!text.includes('cap-a'), 'no Discord ids');
});

test('site API: off without SCHEDULING=1; on, a captain asks and the owner accepts', async () => {
  const { db, s, at } = await league();
  const whenIso = new Date(Date.now() + 5 * 24 * HOUR).toISOString();
  const users = {};
  for (const [key, discordId] of [['owner', 'own-h'], ['captain', 'cap-a'], ['player', 'd-H1'], ['fan', 'fan']]) {
    users[key] = (await db.get('INSERT INTO users (discord_id, discord_name) VALUES (?, ?) RETURNING id', discordId, key)).id;
  }
  const start = async env => {
    const app = createApp({ db, env: { SESSION_SECRET: 's', ADMIN_PASSWORD: 'pw', ...env } });
    const server = createServer(app.handle);
    await new Promise(r => server.listen(0, r));
    const call = async (method, path, who, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method, headers: { Cookie: who ? app.auth.userCookie(users[who]).split(';')[0] : '', ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
        body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      });
      return { status: res.status, json: await res.json() };
    };
    return { call, close: () => server.close() };
  };

  const off = await start({});
  assert.equal((await off.call('GET', '/api/bootstrap', 'owner')).json.me.scheduling, false);
  assert.equal((await off.call('GET', `/api/teams/${s.home_team_id}/scheduling`, 'owner')).status, 404);
  off.close();

  const on = await start({ SCHEDULING: '1' });
  const boot = (await on.call('GET', '/api/bootstrap', 'captain')).json;
  assert.deepEqual([boot.me.scheduling, boot.me.schedules, boot.league_tz], [true, [s.away_team_id], TZ]);
  assert.equal((await on.call('GET', `/api/teams/${s.home_team_id}/scheduling`, null)).status, 401);
  assert.equal((await on.call('GET', `/api/teams/${s.home_team_id}/scheduling`, 'fan')).status, 403);

  // A player saves their own week; nobody else's.
  const player = await db.get("SELECT id FROM players WHERE discord_id = 'd-H1'");
  const body = { tz: 'America/Chicago', weekly: week([6], 18, 22), overrides: [] };
  assert.equal((await on.call('PUT', `/api/players/${player.id}/availability`, 'player', body)).json.tz, 'America/Chicago');
  assert.equal((await on.call('PUT', `/api/players/${player.id}/availability`, 'fan', body)).status, 403);

  const asked = await on.call('POST', `/api/series/${s.id}/requests`, 'captain', { at: whenIso, message: 'ok?' });
  assert.equal(asked.status, 200);
  assert.equal((await on.call('POST', `/api/series/${s.id}/requests`, 'fan', { at: whenIso })).status, 403);
  assert.equal((await on.call('POST', `/api/schedule/requests/${asked.json.id}/accept`, 'captain')).status, 403);
  assert.deepEqual((await on.call('POST', `/api/schedule/requests/${asked.json.id}/accept`, 'owner')).json, { ok: true, status: 'accepted' });
  const series = (await on.call('GET', '/api/bootstrap', null)).json.series.find(x => x.id === s.id);
  assert.equal(new Date(series.scheduled_at).getTime(), Math.round(new Date(whenIso).getTime() / 60e3) * 60e3, 'the accepted time is public');

  // Setting a time directly is for commissioners.
  assert.equal((await on.call('PUT', `/api/admin/series/${s.id}/time`, 'owner', { at: at(1, 20) })).status, 401);
  on.close();
});

test('game day previews: facts, the plain text, the model with names hidden, and when they are due', async () => {
  const { db, s, at } = await league();
  // An earlier meeting between the two teams, won by the visitors, with box scores.
  const earlier = await db.get(`SELECT x.id, x.home_team_id FROM series x WHERE x.id <> ? AND x.stage = 'regular'
    AND x.home_team_id IN (?, ?) AND x.away_team_id IN (?, ?) ORDER BY x.id LIMIT 1`, s.id, s.home_team_id, s.away_team_id, s.home_team_id, s.away_team_id);
  const flip = earlier.home_team_id !== s.home_team_id; // the earlier meeting may have been at the other team's place
  const line = (side, tag, pts) => ({ side: flip ? (side === 'home' ? 'away' : 'home') : side, tag, pts, fgm: pts / 2, fga: pts, reb: 4, ast: 3 });
  for (const n of [1, 2]) {
    await saveGame(db, {
      series_id: earlier.id, game_number: n, home_score: flip ? 60 : 50, away_score: flip ? 50 : 60,
      box: [line('home', 'H1', 30), line('home', 'H2', 20), line('away', 'A*1', 40), line('away', 'A2', 20)],
    });
  }
  await schedule.setSeriesTime(db, s.id, at(1, 20));

  const f = await gameday.previewFacts(db, s.id);
  assert.deepEqual([f.home.matchups, f.away.matchups, f.away.place], ['0-1', '1-0', 1]);
  assert.deepEqual([f.home.top.tag, f.home.top.ppg, f.away.top.tag, f.away.top.ppg], ['H1', 30, 'A*1', 40]);
  assert.equal(f.meetings.length, 1);
  assert.equal(f.meetings[0].score, '2-0');
  assert.ok(f.notes.some(n => /won their last meeting 2-0/.test(n)));

  const plain = await gameday.gamePreview(db, { apiKey: '' }, s.id);
  assert.equal(plain.ai, false);
  assert.match(plain.blurb, /\*\*H1\*\* leads .* at 30 points a game; \*\*A\\\*1\*\* answers/);

  // With a key, the model writes it and never sees a player name.
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ headline: 'Rematch night', blurb: 'P2 torched them last time and P1 wants it back, in a rematch that matters for both.' }) } }] }));
  };
  const ai = await gameday.gamePreview(db, { apiKey: 'k', model: 'gpt-4o', baseUrl: 'http://model.test/v1' }, s.id, fetchImpl);
  assert.equal(ai.ai, true);
  assert.ok(!calls[0].includes('H1') && !calls[0].includes('A*1'));
  assert.match(ai.blurb, /^\*\*A\\\*1\*\* torched them last time and \*\*H1\*\* wants it back/);
  const embed = gameday.previewEmbed(ai, { siteUrl: 'https://league.test/' });
  assert.match(embed.fields[0].value, new RegExp(`<t:${Math.floor(at(1, 20).getTime() / 1000)}:F>`));
  assert.match(embed.fields.find(x => x.name === 'Players to watch').value, /40 PPG/);

  // Due on the day, from 10 o'clock league time; posted once; due again when the game moves.
  const due = async when => (await gameday.previewsDue(db, { tz: TZ, hour: 10, now: when })).map(r => r.id);
  assert.deepEqual(await due(at(0, 15)), [], 'the day before');
  assert.deepEqual(await due(at(1, 9)), [], 'before 10 on the day');
  assert.deepEqual(await due(at(1, 10)), [s.id]);
  await gameday.markPreviewPosted(db, s.id, at(1, 20));
  assert.deepEqual(await due(at(1, 12)), []);
  await schedule.setSeriesTime(db, s.id, at(2, 1)); // 1 am Sunday: still Saturday's game day
  assert.deepEqual(await due(at(1, 12)), [s.id]);
  assert.deepEqual(await due(at(2, 0)), [s.id], 'after midnight it is still due');

  assert.deepEqual((await gameday.remindersDue(db, { minutes: 30, now: new Date(at(2, 1).getTime() - 20 * 60e3) })).map(r => r.id), [s.id]);
  assert.deepEqual(await gameday.remindersDue(db, { minutes: 30, now: new Date(at(2, 1).getTime() - 2 * HOUR) }), []);
});

// ---------- the bot ----------

// A Discord client that remembers what was sent and edited, per channel.
function fakeClient() {
  const sent = [], edited = [];
  const channel = id => ({
    send: async payload => { sent.push({ channel: id, payload }); return { id: `m${sent.length}` }; },
    messages: { edit: async (messageId, payload) => { edited.push({ channel: id, messageId, payload }); } },
  });
  return { sent, edited, channels: { fetch: async id => channel(id) } };
}

function press(client, customId, { userId = 'own-h', name = 'HomeOwner', roles = [], admin = false, values, fields } = {}) {
  const out = [];
  return {
    out, client, customId, values, user: { id: userId, username: name }, member: { displayName: name, roles: { cache: new Set(roles) } },
    memberPermissions: { has: () => admin },
    fields: { getTextInputValue: key => fields?.[key] ?? '' },
    reply: async p => { out.push(p); }, update: async p => { out.push(p); }, showModal: async p => { out.push({ modal: p }); },
  };
}

test('bot: the command, and a request card with the asked team pinged', async () => {
  assert.deepEqual(commands[0].options.map(o => o.name), ['request', 'times', 'upcoming', 'availability', 'set', 'clear', 'setup', 'preview', 'nudge']);
  assert.deepEqual([bot.names, bot.prefix], [['schedule'], 'sched:']);
  const { db, s, now, owner, at } = await league();
  const r = await schedule.createRequest(db, { seriesId: s.id, at: at(1, 20), message: 'bring *everyone*', actor: owner, now });
  const card = requestPayload(r, { pings: ['cap-a'], counts: { from: 5, from_roster: 5, to: 4, to_roster: 5 }, siteUrl: 'https://league.test' });
  assert.match(card.content, /^<@cap-a> /);
  assert.deepEqual(card.allowedMentions, { users: ['cap-a'], roles: [] });
  assert.match(card.embeds[0].description, new RegExp(`<t:${Math.floor(at(1, 20).getTime() / 1000)}:F>`));
  assert.match(card.embeds[0].description, /bring \\\*everyone\\\*/);
  assert.match(card.embeds[0].description, /5 of 5 · .* 4 of 5/);
  assert.deepEqual(card.components[0].components.map(b => b.custom_id), [`sched:accept:${r.id}`, `sched:deny:${r.id}`, `sched:counter:${r.id}`]);
  // No staff set: the team's role is pinged instead.
  assert.deepEqual(requestPayload(r, { roleId: 'role-a' }).allowedMentions, { users: [], roles: ['role-a'] });
  // Answered: no buttons, no pings.
  const closed = requestPayload({ ...r, status: 'denied', responded_by_name: 'AwayCaptain', response_note: 'work' });
  assert.deepEqual([closed.components, closed.content], [[], '']);
  assert.match(closed.embeds[0].description, /Denied\*\* by AwayCaptain/);
});

test('bot: posts requests from the site, takes the buttons, and keeps the card up to date', async () => {
  const { db, s, owner, home, away, fill } = await league();
  const when = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 3 * 24 * HOUR);
  const client = fakeClient();
  const ctx = { db, siteUrl: 'https://league.test', scheduleChannelId: 'c-req', gameDayChannelId: 'c-day', leagueTz: TZ, gameDayHour: 10, ingest: { apiKey: '' } };
  await fill(home, '1'.repeat(168));
  await fill(away, '1'.repeat(168));

  // No channel yet: the request waits.
  const r = await schedule.createRequest(db, { seriesId: s.id, at: when, actor: owner });
  await announceRequests(client, { ...ctx, scheduleChannelId: '' });
  assert.equal(client.sent.length, 0);
  await announceRequests(client, ctx);
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].channel, 'c-req');
  assert.match(client.sent[0].payload.content, /<@cap-a>/);
  assert.match(client.sent[0].payload.embeds[0].description, /5 of 5/);
  await announceRequests(client, ctx);
  assert.equal(client.sent.length, 1, 'posted once');

  // Someone from neither team presses Accept.
  const nosy = press(client, `sched:accept:${r.id}`, { userId: 'fan', name: 'Fan' });
  await handle(nosy, ctx);
  assert.match(nosy.out[0].content, /owners and captains can answer/);
  // The asked team's captain suggests another time from the menu...
  const captain = { userId: 'cap-a', name: 'AwayCaptain' };
  const menu = press(client, `sched:counter:${r.id}`, captain);
  await handle(menu, ctx);
  const select = menu.out[0].components[0].components[0];
  assert.equal(select.custom_id, `sched:pick:${r.id}`);
  assert.ok(select.options.length >= 1 && select.options.every(o => o.value !== when.toISOString()));
  const pick = press(client, `sched:pick:${r.id}`, { ...captain, values: [select.options[0].value] });
  await handle(pick, ctx);
  // ...which closes the first card and posts a new one for the home team.
  assert.equal(client.edited.length, 1);
  assert.deepEqual([client.edited[0].messageId, client.edited[0].payload.components], ['m1', []]);
  assert.match(client.edited[0].payload.embeds[0].description, /suggested another time/);
  assert.equal(client.sent.length, 2);
  assert.match(client.sent[1].payload.content, /<@own-h>/);
  const counter = await db.get("SELECT id, proposed_at FROM schedule_requests WHERE status = 'pending'");

  // The home owner accepts it with the button: the game time is set and the card says so.
  const accept = press(client, `sched:accept:${counter.id}`);
  await handle(accept, ctx);
  assert.match(accept.out[0].content, /^Accepted/);
  assert.equal(new Date((await schedule.getSeries(db, s.id)).scheduled_at).getTime(), new Date(counter.proposed_at).getTime());
  assert.match(client.edited[1].payload.embeds[0].description, /Accepted\*\* by HomeOwner/);
  assert.match(client.sent[2].payload.content, /^✅ <@cap-a> .* is set/);
  assert.equal(await count(db, 'schedule_requests WHERE announced_status IS DISTINCT FROM status'), 0);

  // Deny goes through a form, so a reason can be given.
  const again = await schedule.createRequest(db, { seriesId: s.id, at: new Date(when.getTime() + 5 * HOUR), actor: owner });
  await announceRequests(client, ctx);
  const deny = press(client, `sched:deny:${again.id}`, captain);
  await handle(deny, ctx);
  assert.equal(deny.out[0].modal.custom_id, `sched:denyform:${again.id}`);
  await handle(press(client, `sched:denyform:${again.id}`, { ...captain, fields: { note: 'too late' } }), ctx);
  assert.equal((await schedule.getRequest(db, again.id)).status, 'denied');
  assert.match(client.sent.at(-1).payload.content, /^❌ <@own-h> .*"too late"/);

  // Game day: forced previews go to the game day channel, one embed per matchup; then the reminder.
  const before = client.sent.length;
  assert.equal(await postPreviews(client, ctx, { force: true, now: new Date(new Date(counter.proposed_at).getTime() - 5 * HOUR) }), 1);
  assert.equal(client.sent[before].channel, 'c-day');
  assert.equal(client.sent[before].payload.embeds.length, 1);
  await postReminders(client, ctx, new Date(new Date(counter.proposed_at).getTime() - 10 * 60e3));
  assert.match(client.sent.at(-1).payload.content, /^⏰ .* tips off <t:/);
  await postReminders(client, ctx, new Date(new Date(counter.proposed_at).getTime() - 5 * 60e3));
  assert.equal(client.sent.length, before + 2, 'one reminder per game time');
});

test('availability nudges: who is reminded, when, and only once per weekend', async () => {
  const { db, s, home, away, fill, at } = await league();
  await fill(home, week([6], 19, 23));       // the whole home roster has filled in
  await fill(away.slice(0, 3), week([6], 19, 23));
  // One of the two away players left has no Discord account on their record.
  await db.run('UPDATE players SET discord_id = NULL WHERE id = ?', away[4]);
  const wednesday = hour => at(-2, hour);

  const list = await schedule.nudgeList(db, { tz: TZ, now: wednesday(12) });
  assert.equal(list.week_start, s.start_date);
  assert.equal(list.send_at, wednesday(18).toISOString());
  assert.ok(!list.teams.some(t => t.team_id === s.home_team_id), 'a team with everyone filled in is left out');
  assert.deepEqual(list.teams.find(t => t.team_id === s.away_team_id).players, [{ tag: 'A4', discord_id: 'd-A4' }, { tag: 'A5', discord_id: null }]);
  // Nothing more than a week ahead, and nothing once the weekend is over.
  assert.notEqual((await schedule.nudgeList(db, { tz: TZ, now: at(-12, 12) }))?.week_start, s.start_date);
  assert.notEqual((await schedule.nudgeList(db, { tz: TZ, now: at(4, 12) }))?.week_start, s.start_date);

  // Only the teams of this test have rosters, so empty the other matchups' rosters out of the count.
  const mine = { ...list, teams: list.teams.filter(t => t.team_id === s.away_team_id) };
  const [message] = nudgeMessages(mine, { siteUrl: 'https://league.test/' });
  assert.match(message.content, /Weekend 05 is coming up/);
  assert.match(message.content, /: <@d-A4>, A5\n/);
  assert.match(message.content, /https:\/\/league\.test\/#scheduling$/);
  assert.deepEqual(message.allowedMentions, { users: ['d-A4'] });

  const client = fakeClient();
  const ctx = { db, siteUrl: 'https://league.test', scheduleChannelId: 'c-req', leagueTz: TZ };
  assert.equal(await postNudge(client, { ...ctx, scheduleChannelId: '' }, { now: wednesday(19) }), null);
  assert.equal(await postNudge(client, ctx, { now: wednesday(17) }), 0, 'not before 6 pm on the Wednesday');
  assert.equal(await postNudge(client, ctx, { now: wednesday(18) }), 2);
  assert.equal(client.sent.length, 1);
  assert.equal(await postNudge(client, ctx, { now: at(0, 12) }), 0, 'once per weekend');
  assert.equal(await postNudge(client, ctx, { force: true, now: at(0, 12) }), 2, 'the command sends it again');
  // A matchup with a game time needs no more availability; a player who fills in drops off.
  await schedule.setSeriesTime(db, s.id, at(1, 20));
  assert.ok(!(await schedule.nudgeList(db, { tz: TZ, now: wednesday(19) })).teams.some(t => t.team_id === s.away_team_id));
});

test('each league can have its own channels; a league without any uses the general ones', async () => {
  const { db, s, owner } = await league();
  const client = fakeClient();
  const ctx = { db, leagueTz: TZ, gameDayHour: 10, ingest: { apiKey: '' } };
  const setup = async options => {
    const i = {
      ...press(client, '', { admin: true }), commandName: 'schedule', isChatInputCommand: () => true,
      options: { getSubcommand: () => 'setup', getChannel: k => (options[k] ? { id: options[k] } : null), getString: k => options[k] ?? null },
    };
    await handle(i, ctx);
    return i.out[0].content;
  };
  assert.deepEqual(commands[0].options.find(o => o.name === 'setup').options.map(o => o.name), ['requests', 'gameday', 'league']);

  // Only the Premier League has channels: G-League requests wait.
  await setup({ requests: 'c-prem', league: 'premier' });
  assert.deepEqual(await channels(ctx, 'premier'), { requests: 'c-prem', gameday: 'c-prem' });
  assert.deepEqual(await channels(ctx, 'affiliate'), { requests: '', gameday: '' });
  // General channels, then the G-League's own requests channel on top.
  await setup({ requests: 'c-all', gameday: 'c-day' });
  assert.deepEqual(await channels(ctx, 'affiliate'), { requests: 'c-all', gameday: 'c-day' });
  assert.deepEqual(await channels(ctx, 'premier'), { requests: 'c-prem', gameday: 'c-day' });
  const reply = await setup({ requests: 'c-g', gameday: 'c-gday', league: 'affiliate' });
  assert.match(reply, /\*\*Premier League\*\* · requests: <#c-prem> · game day previews and reminders: <#c-day>\n\*\*G-League\*\* · requests: <#c-g> · game day previews and reminders: <#c-gday>/);

  // A request in each league lands in that league's channel.
  const g = await db.get(`SELECT s.* FROM series s JOIN weeks w ON w.id = s.week_id WHERE s.league_id = 'affiliate' AND s.stage = 'regular' ORDER BY w.number DESC, s.id LIMIT 1`);
  const when = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 3 * 24 * HOUR);
  await schedule.createRequest(db, { seriesId: s.id, at: when, actor: owner });
  await schedule.createRequest(db, { seriesId: g.id, at: new Date(when.getTime() + 5 * HOUR), actor: { ...COMMISSIONER, teams: [] }, teamId: g.home_team_id });
  client.sent.length = 0;
  await announceRequests(client, ctx);
  assert.deepEqual(client.sent.map(m => m.channel).sort(), ['c-g', 'c-prem']);

  // Game day previews and the reminder before tip-off, too.
  const soon = new Date(Date.now() + 20 * 60e3);
  await schedule.setSeriesTime(db, s.id, soon);
  await schedule.setSeriesTime(db, g.id, new Date(soon.getTime() + 3 * HOUR));
  client.sent.length = 0;
  assert.equal(await postPreviews(client, ctx, { force: true }), 2);
  assert.deepEqual(client.sent.map(m => [m.channel, m.payload.embeds.length]).sort(), [['c-day', 1], ['c-gday', 1]]);
  client.sent.length = 0;
  await postReminders(client, ctx);
  assert.deepEqual(client.sent.map(m => m.channel), ['c-day']);
});

test('a withdrawn team: its matchups are left out of scheduling and nudges', async () => {
  const { db, s, now, owner, at } = await league();
  assert.equal((await db.get("SELECT withdrawn FROM teams WHERE league_id = 'premier' AND name = 'Mexico'")).withdrawn, true);
  assert.equal(await count(db, 'teams WHERE withdrawn'), 1);
  const open = async () => (await schedule.teamScheduling(db, s.home_team_id, owner, { tz: TZ, now })).matchups.map(m => m.series_id);
  assert.ok((await open()).includes(s.id));
  assert.ok((await schedule.nudgeList(db, { tz: TZ, now })).teams.some(t => t.team_id === s.away_team_id));

  await db.run('UPDATE teams SET withdrawn = TRUE WHERE id = ?', s.away_team_id);
  assert.ok(!(await open()).includes(s.id));
  assert.ok(!((await schedule.nudgeList(db, { tz: TZ, now }))?.teams ?? []).some(t => t.team_id === s.away_team_id));
  // The G-League teams carry the league's own names.
  assert.deepEqual((await db.all("SELECT name FROM teams WHERE league_id = 'affiliate' ORDER BY name")).map(t => t.name),
    ['Brazilian Flight', 'Dublin Hounds', 'Maui Mantis Shrimp', 'Northern Lights', 'Pittsburgh', 'Port-au-Price Pirates']);
  void at;
});
