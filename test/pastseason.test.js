// Past seasons: importing a season export file (season-import/) into the past_* tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { connectLocal } from '../src/db-local.js';
import * as api from '../src/api.js';
import * as past from '../src/pastseason.js';

const example = () => JSON.parse(readFileSync(new URL('../season-import/season-export.example.json', import.meta.url), 'utf8'));
const count = async (db, table) => (await db.get(`SELECT COUNT(*)::int AS n FROM ${table}`)).n;

test('the example file imports as a past season and leaves the live league alone', async () => {
  const db = await connectLocal();
  const before = { teams: await count(db, 'teams'), players: await count(db, 'players'), games: await count(db, 'games') };

  const preview = await past.previewImport(db, example());
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.counts, { leagues: 1, teams: 2, players: 4, games: 2, lines: 4, totals: 1 });
  assert.equal(preview.replaces, false);
  assert.deepEqual(preview.warnings, []);
  assert.equal(await count(db, 'past_seasons'), 0); // a preview stores nothing

  const done = await past.importSeason(db, example());
  assert.deepEqual({ teams: await count(db, 'teams'), players: await count(db, 'players'), games: await count(db, 'games') }, before);
  assert.deepEqual((await api.bootstrap(db, { admin: false })).past_seasons.map(s => [s.name, s.games, s.players, s.unlinked]), [['Season 1', 2, 4, 4]]);

  const s = await past.pastSeason(db, done.id);
  assert.equal(s.season.video_game, 'NBA 2K26');
  assert.equal(s.season.awards[0].winner, 'SamplePlayer1');
  assert.equal(s.teams.length, 2);
  assert.deepEqual(s.teams[0].captains, ['SamplePlayer1']);
  assert.equal(s.roster.length, 4);
  assert.deepEqual(s.games.map(g => [g.week, g.game_number, g.home_score, g.away_score, g.forfeit]), [[1, 1, 42, 37, null], [1, 2, 0, 0, 'away']]);
  assert.equal(s.lines.length, 4);
  // A stat the old site did not record stays empty, not zero.
  const four = s.people.find(p => p.name === 'SamplePlayer4');
  const line = s.lines.find(l => l.person_id === four.id);
  assert.equal(line.stl, null);
  assert.equal(line.pts, 15);

  // The same season again replaces it instead of doubling it.
  const again = await past.importSeason(db, example());
  assert.equal(again.replaces, true);
  assert.equal(await count(db, 'past_seasons'), 1);
  assert.equal(await count(db, 'past_games'), 2);
  assert.equal(await count(db, 'past_box_scores'), 4);

  await past.deletePastSeason(db, again.id);
  for (const t of ['past_seasons', 'past_teams', 'past_people', 'past_roster', 'past_games', 'past_box_scores']) assert.equal(await count(db, t), 0);
  await assert.rejects(past.pastSeason(db, again.id), /Season not found/);
});

test('names are linked to profiles by Discord id, tag, Steam tag or alias, and nobody is created', async () => {
  const db = await connectLocal();
  const add = async (tag, extra = {}) => (await db.get('INSERT INTO players (discord_tag, discord_id, steam_tag) VALUES (?, ?, ?) RETURNING id', tag, extra.discord ?? null, extra.steam ?? '')).id;
  const one = await add('sampleplayer1');                      // the file's discord_tag
  const two = await add('Deuce', { steam: 'SAMPLEPLAYER2' });  // Steam tag, any capitals
  const three = await add('Trey');
  await api.addAlias(db, three, { commissioner: true }, { alias: 'SamplePlayer3' });
  const doc = example();
  doc.players[3].discord_id = '555000111';
  const four = await add('Quad', { discord: '555000111' });
  const players = await count(db, 'players');

  const done = await past.importSeason(db, doc);
  assert.equal(await count(db, 'players'), players);
  assert.deepEqual(done.linked.map(l => [l.name, l.player_id, l.via]), [
    ['SamplePlayer1', one, 'SamplePlayer1'],['SamplePlayer2', two, 'SamplePlayer2'], ['SamplePlayer3', three, 'SamplePlayer3'], ['SamplePlayer4', four, 'Discord id'],
  ]);
  assert.deepEqual(done.unlinked, []);

  // The profile shows the past season's totals.
  const { past: rows } = await api.playerLog(db, one);
  assert.deepEqual(rows.map(r => [r.season, r.team, r.league, r.gp, r.pts, r.ast]), [['Season 1', 'Example Hawks', 'Premier League', 1, 24, 9]]);
  assert.deepEqual((await api.playerLog(db, await add('Nobody'))).past, []);
});

test('a name two profiles share is left unlinked, and can be linked later', async () => {
  const db = await connectLocal();
  const a = (await db.get("INSERT INTO players (discord_tag) VALUES ('SamplePlayer2') RETURNING id")).id;
  await db.run("INSERT INTO players (discord_tag, steam_tag) VALUES ('Other', 'samplePLAYER2')");
  const done = await past.importSeason(db, example());
  assert.deepEqual(done.ambiguous, [{ name: 'SamplePlayer2', tags: ['SamplePlayer2', 'Other'] }]);
  assert.equal(done.linked.length, 0);

  await db.run("UPDATE players SET steam_tag = '' WHERE discord_tag = 'Other'");
  const b = (await db.get("INSERT INTO players (discord_tag) VALUES ('Sample Player 1') RETURNING id")).id; // one of the file's other_names
  const relinked = await past.relinkSeason(db, done.id);
  assert.deepEqual(relinked.linked.map(l => [l.name, l.player_id]), [['SamplePlayer1', b], ['SamplePlayer2', a]]);
  assert.deepEqual(relinked.unlinked, ['SamplePlayer3', 'SamplePlayer4']);
  assert.equal((await api.playerLog(db, a)).past[0].reb, 12);
});

test('a file with mistakes is refused with the reasons, and odd numbers are flagged', async () => {
  const db = await connectLocal();
  await assert.rejects(past.previewImport(db, { hello: 1 }), /not a season export file/);
  await assert.rejects(past.previewImport(db, [1]), /not a season export file/);
  await assert.rejects(past.previewImport(db, { ...example(), version: 2 }), /version/);

  const bad = example();
  bad.games[0].home_team = 'Example Hwaks';
  bad.games[1].league = 'Second Division';
  bad.players.push({ name: 'sampleplayer1' });
  bad.season.name = '';
  const preview = await past.previewImport(db, bad);
  assert.equal(preview.ok, false);
  assert.deepEqual(preview.errors, [
    'season.name is missing.',
    'players: "sampleplayer1" is listed more than once.',
    'games[0] (game-0001): team "Example Hwaks" is not a team in Premier League.',
    'games[1] (game-0002): league "Second Division" is not in leagues.',
  ]);
  await assert.rejects(past.importSeason(db, bad), /problems to fix first: season\.name is missing/);
  assert.equal(await count(db, 'past_seasons'), 0);

  const line = example();
  line.games[0].box_score[0].stats.pts = '24';
  line.games[0].box_score[1].side = 'left';
  line.games[0].box_score.push({ ...line.games[0].box_score[2] });
  assert.deepEqual((await past.previewImport(db, line)).errors, [
    'games[0] (game-0001): SamplePlayer1 has a pts value that is not a whole number or null.',
    'games[0] (game-0001): SamplePlayer2 needs side "home" or "away".',
    'games[0] (game-0001): SamplePlayer3 has more than one line.',
  ]);

  // Things that import, with a note for the commissioner.
  const odd = example();
  odd.games[0].home_score = 50;
  odd.games[0].box_score[2].stats.fgm = 25;
  odd.games[0].box_score[3].player = 'Mystery Guest';
  odd.games[1].forfeit = null;
  const report = await past.previewImport(db, odd);
  assert.equal(report.ok, true);
  assert.deepEqual(report.warnings, [
    'Example Bulls at Example Hawks, week 1, game 1: SamplePlayer3 has more makes than attempts.',
    'Example Bulls at Example Hawks, week 1, game 1: player points add up to 42-37, but the score is 50-37.',
    'Example Bulls at Example Hawks, week 1, game 2: the score is tied 0-0 and it is not marked as a forfeit.',
    '1 name is in a roster or box score but not in the players list: Mystery Guest.',
  ]);
  assert.equal(report.counts.players, 5);
});

test('the backup includes past seasons', async () => {
  const db = await connectLocal();
  await past.importSeason(db, example());
  const backup = await api.exportAll(db);
  assert.equal(backup.past_games.length, 2);
  assert.equal(backup.past_box_scores.length, 4);
});

test('a season with only standings lines and per-game averages imports and shows on profiles', async () => {
  const db = await connectLocal();
  const doc = {
    format: 'soul-runner-season-export', version: 1, season: { name: 'Summary Season' },
    leagues: [{ name: 'Premier', teams: [
      { name: 'Reds', final_record: { wins: 5, losses: 1, points_for: 400, points_against: 300 } },
      { name: 'Blues', final_record: { wins: 1, losses: 5 } },
    ] }],
    players: [{ name: 'Old Name', other_names: ['SumGuy'] }],
    season_totals: [
      { player: 'Old Name', league: 'Premier', team: 'Reds', games_played: 4, per_game: { ppg: 20.5, rpg: 3, apg: 1.5 } },
      { player: 'Totals Guy', team: 'Blues', games_played: 2, totals: { pts: 30, reb: 4 } },
    ],
  };
  await db.run("INSERT INTO players (discord_tag) VALUES ('SumGuy')");
  const player = await db.get("SELECT id FROM players WHERE discord_tag = 'SumGuy'");

  const preview = await past.previewImport(db, doc);
  assert.equal(preview.ok, true, preview.errors.join(' '));
  assert.deepEqual(preview.counts, { leagues: 1, teams: 2, players: 2, games: 0, lines: 0, totals: 2 });
  await assert.rejects(past.importSeason(db, { ...doc, season_totals: [{ ...doc.season_totals[0], games_played: 0 }] }), /games_played/);

  const { id } = await past.importSeason(db, doc);
  const s = await past.pastSeason(db, id);
  assert.deepEqual(s.teams.map(t => [t.name, t.wins, t.losses, t.points_for, t.points_against]), [['Reds', 5, 1, 400, 300], ['Blues', 1, 5, null, null]]);
  assert.deepEqual(s.totals.map(t => [t.team, t.gp, t.ppg, t.rpg, t.spg]), [['Reds', 4, 20.5, 3, null], ['Blues', 2, 15, 2, null]]);

  const [line] = (await api.playerLog(db, player.id)).past;
  assert.deepEqual([line.season, line.team, line.gp, line.pts, line.ast, line.stl], ['Summary Season', 'Reds (Premier)', 4, 82, 6, null]);
  await past.deletePastSeason(db, id);
  assert.equal(await count(db, 'past_totals'), 0);
});
