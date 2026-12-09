// Past seasons: a finished season loaded from a season export file (the format is
// season-import/season-export.schema.json). The season is stored in its own past_* tables, so
// the live league's teams, schedule and stats are never touched.
//
//   readExport(doc)        checks a file and turns it into rows; no database
//   previewImport(db, doc) what importing would do: counts, problems, which names match a profile
//   importSeason(db, doc)  stores it; a season with the same name is replaced
//   relinkSeason(db, id)   matches the season's names against player profiles again
//
// Names in the file are linked to a profile on this site when the Discord id matches, or when
// exactly one profile has one of the person's names as its Discord tag, Steam tag or an alias.
// Nobody is created: a name with no match stays a plain name, and can be linked later by adding
// the name as an alias on the right profile and pressing "Match players again".
import { STAT_KEYS, UserError } from './league.js';

const FORMAT = 'soul-runner-season-export';
const STAGES = ['regular', 'quarterfinal', 'semifinal', 'final', 'other'];
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C', '6TH', '7TH'];
const MAX_GAMES = 5000, MAX_PEOPLE = 3000, MAX_LINES = 40, MAX_NOTES = 200;

const str = (v, max = 120) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');
const arr = v => (Array.isArray(v) ? v : []);
const low = s => s.toLowerCase();
const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(str(v)) ? str(v) : null);
const whole = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
const count = (v, max) => (whole(v, max) ? v : null);
// Per-game columns of a summary line, and the box score stat each one averages.
const PER_GAME = { ppg: 'pts', rpg: 'reb', apg: 'ast', spg: 'stl', bpg: 'blk', topg: 'tov' };
const json = (v, fallback) => { try { return JSON.parse(v); } catch { return fallback; } };

// Checks a file and returns its rows. Problems that stop an import go in `errors`; things worth
// a look that do not (points that do not add up to the score, say) go in `warnings`.
export function readExport(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.format !== FORMAT) {
    throw new UserError(`That is not a season export file: "format" should be "${FORMAT}".`);
  }
  if (doc.version !== 1) throw new UserError('This season export is a version this site cannot read (expected version 1).');
  const errors = [], warnings = [];
  let moreErrors = 0, moreWarnings = 0;
  const err = m => (errors.length < 40 ? errors.push(m) : moreErrors++);
  const warn = m => (warnings.length < MAX_NOTES ? warnings.push(m) : moreWarnings++);

  const season = {
    name: str(doc.season?.name), video_game: str(doc.season?.video_game),
    start_date: day(doc.season?.start_date), end_date: day(doc.season?.end_date), source: str(doc.source?.site_name),
  };
  if (!season.name) err('season.name is missing.');

  // People, by lower-case name.
  const people = new Map();
  for (const [i, p] of arr(doc.players).entries()) {
    const name = str(p?.name);
    if (!name) { err(`players[${i}]: name is missing.`); continue; }
    if (people.has(low(name))) { err(`players: "${name}" is listed more than once.`); continue; }
    const names = [];
    for (const n of [name, p.discord_tag, p.gamertag, ...arr(p.other_names)].map(x => str(x))) {
      if (n && !names.some(x => low(x) === low(n))) names.push(n);
    }
    const discordId = /^\d{5,25}$/.test(str(p.discord_id)) ? str(p.discord_id) : null;
    people.set(low(name), { name, names, discord_id: discordId });
  }
  const unlisted = new Set();
  const person = (value, where) => {
    const name = str(value);
    if (!name) { err(`${where}: a player name is missing.`); return null; }
    if (!people.has(low(name))) {
      people.set(low(name), { name, names: [name], discord_id: null });
      unlisted.add(name);
    }
    return people.get(low(name));
  };

  // Teams, by league + name.
  const leagues = [];
  const teams = new Map();
  const teamKey = (league, name) => `${low(league)}\n${low(name)}`;
  for (const [i, l] of arr(doc.leagues).entries()) {
    const league = str(l?.name);
    if (!league) { err(`leagues[${i}]: name is missing.`); continue; }
    if (leagues.some(x => low(x) === low(league))) { err(`leagues: "${league}" is listed more than once.`); continue; }
    leagues.push(league);
    for (const [j, t] of arr(l.teams).entries()) {
      const name = str(t?.name);
      if (!name) { err(`${league} teams[${j}]: name is missing.`); continue; }
      if (teams.has(teamKey(league, name))) { err(`${league}: team "${name}" is listed more than once.`); continue; }
      const roster = [];
      for (const r of arr(t.roster)) {
        const p = person(r?.player, `${name} roster`);
        if (p && !roster.some(x => x.person === p)) roster.push({ person: p, position: POSITIONS.includes(r.position) ? r.position : '' });
      }
      teams.set(teamKey(league, name), {
        league, name, abbreviation: str(t.abbreviation, 12), owner: str(t.owner),
        captains: arr(t.captains).map(c => str(c)).filter(Boolean).slice(0, 10), roster,
        // The standings line the source shows; used when the file has no games for the league.
        record: {
          wins: count(t.final_record?.wins, 10000), losses: count(t.final_record?.losses, 10000),
          points_for: count(t.final_record?.points_for, 1000000), points_against: count(t.final_record?.points_against, 1000000),
        },
      });
    }
  }
  if (!leagues.length) err('leagues: there are no leagues in the file.');

  // Games and box scores.
  const games = [];
  let lineCount = 0;
  const list = arr(doc.games);
  if (!Array.isArray(doc.games) && !arr(doc.season_totals).length) err('games is missing.');
  if (list.length > MAX_GAMES) err(`games: ${list.length} games is more than this site imports at once (${MAX_GAMES}).`);
  for (const [i, g] of list.slice(0, MAX_GAMES).entries()) {
    const league = leagues.find(x => low(x) === low(str(g?.league)));
    const where = `games[${i}]${str(g?.source_id) ? ` (${str(g.source_id, 40)})` : ''}`;
    if (!league) { err(`${where}: league "${str(g?.league)}" is not in leagues.`); continue; }
    const home = teams.get(teamKey(league, str(g.home_team))), away = teams.get(teamKey(league, str(g.away_team)));
    if (!home || !away) { err(`${where}: team "${str(home ? g.away_team : g.home_team)}" is not a team in ${league}.`); continue; }
    if (home === away) { err(`${where}: home and away are the same team.`); continue; }
    if (!whole(g.home_score, 1000) || !whole(g.away_score, 1000)) { err(`${where}: home_score and away_score must be whole numbers.`); continue; }
    const label = `${away.name} at ${home.name}${Number.isInteger(g.week) ? `, week ${g.week}` : ''}${Number.isInteger(g.game_number) ? `, game ${g.game_number}` : ''}`;
    const lines = [];
    const sum = { home: 0, away: 0 };
    let scored = true;
    if (arr(g.box_score).length > MAX_LINES) err(`${where}: more than ${MAX_LINES} box score lines.`);
    for (const l of arr(g.box_score).slice(0, MAX_LINES)) {
      const p = person(l?.player, where);
      if (!p) continue;
      if (l.side !== 'home' && l.side !== 'away') { err(`${where}: ${p.name} needs side "home" or "away".`); continue; }
      if (lines.some(x => x.person === p)) { err(`${where}: ${p.name} has more than one line.`); continue; }
      const stats = {};
      let bad = '';
      for (const k of STAT_KEYS) {
        const v = l.stats?.[k];
        if (v === null || v === undefined) stats[k] = null;
        else if (whole(v, 10000)) stats[k] = v;
        else bad = k;
      }
      if (bad) { err(`${where}: ${p.name} has a ${bad} value that is not a whole number or null.`); continue; }
      const s = stats;
      if ((s.fgm ?? 0) > (s.fga ?? Infinity) || (s.tpm ?? 0) > (s.tpa ?? Infinity) || (s.ftm ?? 0) > (s.fta ?? Infinity)) warn(`${label}: ${p.name} has more makes than attempts.`);
      else if (s.pts !== null && s.fgm !== null && s.tpm !== null && s.ftm !== null && s.pts !== 2 * s.fgm + s.tpm + s.ftm) {
        warn(`${label}: ${p.name}'s ${s.pts} points do not match the shots made (${2 * s.fgm + s.tpm + s.ftm}).`);
      }
      if (s.pts === null) scored = false; else sum[l.side] += s.pts;
      lines.push({ person: p, side: l.side, position: POSITIONS.includes(l.position) ? l.position : '', stats });
    }
    const forfeit = g.forfeit === 'home' || g.forfeit === 'away' ? g.forfeit : null;
    if (lines.length && scored && !forfeit && (sum.home !== g.home_score || sum.away !== g.away_score)) {
      warn(`${label}: player points add up to ${sum.home}-${sum.away}, but the score is ${g.home_score}-${g.away_score}.`);
    }
    if (!forfeit && g.home_score === g.away_score) warn(`${label}: the score is tied ${g.home_score}-${g.away_score} and it is not marked as a forfeit.`);
    lineCount += lines.length;
    games.push({
      seq: i, league, stage: STAGES.includes(g.stage) ? g.stage : 'other', stage_label: str(g.stage_label, 60),
      week: whole(g.week, 500) ? g.week : null, day: day(g.date), game_number: whole(g.game_number, 9) ? g.game_number : null,
      home, away, home_score: g.home_score, away_score: g.away_score, forfeit,
      overtime: typeof g.overtime === 'boolean' ? g.overtime : null, notes: str(g.notes, 300), lines,
    });
  }
  // Season lines per player: per-game averages ("per_game"), or totals that are divided by the
  // games played. Shown when the file has no box scores for the league.
  const totals = [];
  for (const [i, s] of arr(doc.season_totals).entries()) {
    const where = `season_totals[${i}]`;
    const league = leagues.find(x => low(x) === low(str(s?.league))) ?? (leagues.length === 1 ? leagues[0] : null);
    if (!league) { err(`${where}: league "${str(s?.league)}" is not in leagues.`); continue; }
    const p = person(s.player, where);
    if (!p) continue;
    if (!whole(s.games_played, 10000) || !s.games_played) { err(`${where}: ${p.name} needs games_played of 1 or more.`); continue; }
    if (totals.some(x => x.person === p && x.league === league)) { err(`${where}: ${p.name} has more than one line in ${league}.`); continue; }
    const line = { person: p, league, team: str(s.team), gp: s.games_played };
    for (const [col, stat] of Object.entries(PER_GAME)) {
      const avg = s.per_game?.[col], sum = s.totals?.[stat];
      line[col] = typeof avg === 'number' && avg >= 0 && avg < 1000 ? avg : whole(sum, 100000) ? sum / s.games_played : null;
    }
    totals.push(line);
  }
  if (people.size > MAX_PEOPLE) err(`players: ${people.size} players is more than this site imports at once (${MAX_PEOPLE}).`);
  if (unlisted.size) {
    const names = [...unlisted];
    warn(`${names.length} name${names.length === 1 ? ' is' : 's are'} in a roster or box score but not in the players list: ${names.slice(0, 12).join(', ')}${names.length > 12 ? '…' : ''}.`);
  }
  if (moreErrors) errors.push(`…and ${moreErrors} more.`);
  if (moreWarnings) warnings.push(`…and ${moreWarnings} more.`);

  const awards = arr(doc.awards).map(a => ({ award: str(a?.award, 80), league: str(a?.league), winner: str(a?.winner), winner_type: a?.winner_type === 'team' ? 'team' : 'player' }))
    .filter(a => a.award && a.winner).slice(0, 100);
  const unknowns = arr(doc.unknowns).map(u => str(u, 400)).filter(Boolean).slice(0, MAX_NOTES);
  return {
    season, leagues, teams: [...teams.values()], people: [...people.values()], games, totals, awards, unknowns, errors, warnings,
    counts: { leagues: leagues.length, teams: teams.size, players: people.size, games: games.length, lines: lineCount, totals: totals.length },
  };
}

// ---------- matching names to profiles ----------

async function profileIndex(db) {
  const byName = new Map(), byDiscord = new Map(), tag = new Map();
  const add = (name, id) => {
    if (!name) return;
    const k = low(name);
    if (!byName.has(k)) byName.set(k, new Set());
    byName.get(k).add(id);
  };
  for (const p of await db.all('SELECT id, discord_tag, steam_tag, discord_id FROM players')) {
    tag.set(p.id, p.discord_tag);
    add(p.discord_tag, p.id);
    add(p.steam_tag, p.id);
    if (p.discord_id) byDiscord.set(p.discord_id, p.id);
  }
  for (const a of await db.all('SELECT player_id, alias FROM player_aliases')) add(a.alias, a.player_id);
  return { byName, byDiscord, tag };
}

// { player_id, via } | { player_id: null, ambiguous: [tags] } | { player_id: null }
function matchPerson(ix, p) {
  if (p.discord_id && ix.byDiscord.has(p.discord_id)) return { player_id: ix.byDiscord.get(p.discord_id), via: 'Discord id' };
  const hits = new Map();
  for (const n of p.names) for (const id of ix.byName.get(low(n)) ?? []) if (!hits.has(id)) hits.set(id, n);
  if (hits.size === 1) {
    const [[id, name]] = hits;
    return { player_id: id, via: name };
  }
  return hits.size ? { player_id: null, ambiguous: [...hits.keys()].map(id => ix.tag.get(id)) } : { player_id: null };
}

function matchReport(ix, people) {
  const linked = [], unlinked = [], ambiguous = [];
  const matches = new Map();
  const taken = new Map();
  for (const p of people) {
    const m = matchPerson(ix, p);
    matches.set(p, m.player_id);
    if (m.player_id) {
      linked.push({ name: p.name, player_id: m.player_id, tag: ix.tag.get(m.player_id), via: m.via });
      taken.set(m.player_id, [...(taken.get(m.player_id) ?? []), p.name]);
    } else if (m.ambiguous) ambiguous.push({ name: p.name, tags: m.ambiguous });
    else unlinked.push(p.name);
  }
  const shared = [...taken].filter(([, names]) => names.length > 1).map(([id, names]) => ({ tag: ix.tag.get(id), names }));
  return { matches, linked, unlinked, ambiguous, shared };
}

const summary = (parsed, m, replaces) => ({
  ok: !parsed.errors.length, season: parsed.season.name, replaces, counts: parsed.counts,
  errors: parsed.errors, warnings: parsed.warnings, unknowns: parsed.unknowns,
  linked: m.linked, unlinked: m.unlinked, ambiguous: m.ambiguous, shared: m.shared,
});

const existing = (db, name) => db.get('SELECT id FROM past_seasons WHERE lower(name) = lower(?)', name);

export async function previewImport(db, doc) {
  const parsed = readExport(doc);
  const m = matchReport(await profileIndex(db), parsed.people);
  return summary(parsed, m, Boolean(parsed.season.name && await existing(db, parsed.season.name)));
}

// ---------- import ----------

async function insertMany(t, table, cols, rows, returning = '') {
  const out = [];
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES ${chunk.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')}${returning ? ` RETURNING ${returning}` : ''}`;
    if (returning) out.push(...await t.all(sql, ...chunk.flat()));
    else await t.run(sql, ...chunk.flat());
  }
  return out;
}

export async function importSeason(db, doc) {
  const parsed = readExport(doc);
  if (parsed.errors.length) {
    throw new UserError(`The file has ${parsed.errors.length === 1 ? 'a problem' : 'problems'} to fix first: ${parsed.errors[0]}`);
  }
  return db.tx(async t => {
    const m = matchReport(await profileIndex(t), parsed.people);
    const old = await existing(t, parsed.season.name);
    if (old) await t.run('DELETE FROM past_seasons WHERE id = ?', old.id);
    const s = parsed.season;
    const { id } = await t.get(`INSERT INTO past_seasons (name, video_game, start_date, end_date, source, awards, unknowns)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`, s.name, s.video_game, s.start_date, s.end_date, s.source,
    JSON.stringify(parsed.awards), JSON.stringify(parsed.unknowns));

    const teamRows = await insertMany(t, 'past_teams', ['season_id', 'league', 'name', 'abbreviation', 'owner', 'captains', 'wins', 'losses', 'points_for', 'points_against'],
      parsed.teams.map(x => [id, x.league, x.name, x.abbreviation, x.owner, JSON.stringify(x.captains), x.record.wins, x.record.losses, x.record.points_for, x.record.points_against]), 'id, league, name');
    const teamId = new Map(teamRows.map(r => [`${r.league}\n${r.name}`, r.id]));
    const tid = x => teamId.get(`${x.league}\n${x.name}`);

    const peopleRows = await insertMany(t, 'past_people', ['season_id', 'name', 'names', 'discord_id', 'player_id'],
      parsed.people.map(p => [id, p.name, JSON.stringify(p.names), p.discord_id, m.matches.get(p)]), 'id, name');
    const personId = new Map(peopleRows.map(r => [r.name, r.id]));

    await insertMany(t, 'past_roster', ['team_id', 'person_id', 'position'],
      parsed.teams.flatMap(x => x.roster.map(r => [tid(x), personId.get(r.person.name), r.position])));

    const gameRows = await insertMany(t, 'past_games',
      ['season_id', 'seq', 'league', 'stage', 'stage_label', 'week', 'day', 'game_number', 'home_team_id', 'away_team_id', 'home_score', 'away_score', 'forfeit', 'overtime', 'notes'],
      parsed.games.map(g => [id, g.seq, g.league, g.stage, g.stage_label, g.week, g.day, g.game_number, tid(g.home), tid(g.away), g.home_score, g.away_score, g.forfeit, g.overtime, g.notes]),
      'id, seq');
    const gameId = new Map(gameRows.map(r => [r.seq, r.id]));

    await insertMany(t, 'past_box_scores', ['game_id', 'person_id', 'team_id', 'position', ...STAT_KEYS],
      parsed.games.flatMap(g => g.lines.map(l => [gameId.get(g.seq), personId.get(l.person.name), tid(l.side === 'home' ? g.home : g.away), l.position, ...STAT_KEYS.map(k => l.stats[k])])));
    await insertMany(t, 'past_totals', ['season_id', 'person_id', 'league', 'team', 'gp', ...Object.keys(PER_GAME)],
      parsed.totals.map(x => [id, personId.get(x.person.name), x.league, x.team, x.gp, ...Object.keys(PER_GAME).map(k => x[k])]));
    return { id, ...summary(parsed, m, Boolean(old)) };
  });
}

// Matches the season's names against the player profiles again (after adding an alias, say).
// Only names with no profile yet are looked at, so a link is never taken away.
export async function relinkSeason(db, id) {
  if (!await db.get('SELECT id FROM past_seasons WHERE id = ?', id)) throw new UserError('Season not found.', 404);
  return db.tx(async t => {
    const ix = await profileIndex(t);
    const people = (await t.all('SELECT id, name, names, discord_id FROM past_people WHERE season_id = ? AND player_id IS NULL ORDER BY id', id))
      .map(p => ({ ...p, names: json(p.names, [p.name]) }));
    const m = matchReport(ix, people);
    for (const p of people) {
      if (m.matches.get(p)) await t.run('UPDATE past_people SET player_id = ? WHERE id = ?', m.matches.get(p), p.id);
    }
    return { linked: m.linked, unlinked: m.unlinked, ambiguous: m.ambiguous };
  });
}

export async function deletePastSeason(db, id) {
  const { changes } = await db.run('DELETE FROM past_seasons WHERE id = ?', id);
  if (!changes) throw new UserError('Season not found.', 404);
  return { ok: true };
}

// ---------- reading ----------

export async function listPastSeasons(db) {
  return db.all(`SELECT s.id, s.name, s.video_game, s.start_date, s.end_date, s.imported_at,
      (SELECT COUNT(*)::int FROM past_games g WHERE g.season_id = s.id) AS games,
      (SELECT COUNT(*)::int FROM past_people p WHERE p.season_id = s.id) AS players,
      (SELECT COUNT(*)::int FROM past_people p WHERE p.season_id = s.id AND p.player_id IS NULL) AS unlinked
    FROM past_seasons s ORDER BY s.start_date DESC NULLS LAST, s.id DESC`);
}

// The whole season in one payload; the page works out standings and leaders from it.
export async function pastSeason(db, id) {
  const season = await db.get('SELECT * FROM past_seasons WHERE id = ?', id);
  if (!season) throw new UserError('Season not found.', 404);
  const [teams, people, roster, games, lines, totals] = await Promise.all([
    db.all('SELECT id, league, name, abbreviation, owner, captains, wins, losses, points_for, points_against FROM past_teams WHERE season_id = ? ORDER BY id', id),
    db.all('SELECT id, name, player_id FROM past_people WHERE season_id = ? ORDER BY lower(name)', id),
    db.all('SELECT r.team_id, r.person_id, r.position FROM past_roster r JOIN past_teams t ON t.id = r.team_id WHERE t.season_id = ?', id),
    db.all(`SELECT id, league, stage, stage_label, week, day, game_number, home_team_id, away_team_id, home_score, away_score, forfeit, overtime, notes
      FROM past_games WHERE season_id = ? ORDER BY seq`, id),
    db.all(`SELECT b.game_id, b.person_id, b.team_id, b.position, ${STAT_KEYS.map(k => `b.${k}`).join(', ')}
      FROM past_box_scores b JOIN past_games g ON g.id = b.game_id WHERE g.season_id = ?`, id),
    db.all('SELECT person_id, league, team, gp, ppg, rpg, apg, spg, bpg, topg FROM past_totals WHERE season_id = ? ORDER BY id', id),
  ]);
  return {
    season: { ...season, awards: json(season.awards, []), unknowns: json(season.unknowns, []) },
    teams: teams.map(t => ({ ...t, captains: json(t.captains, []) })), people, roster, games, lines, totals,
  };
}

// A profile's totals in past seasons: one row per season and team.
export async function playerPast(db, playerId) {
  // Summary lines, for a league with no games in the file: the averages times the games, so the
  // page divides them back.
  const summaries = (await db.all(`SELECT s.id AS season_id, s.name AS season, x.team, x.league, x.gp, x.ppg, x.rpg, x.apg, x.spg, x.bpg, x.topg
    FROM past_totals x JOIN past_people p ON p.id = x.person_id JOIN past_seasons s ON s.id = x.season_id
    WHERE p.player_id = ? AND NOT EXISTS (SELECT 1 FROM past_games g WHERE g.season_id = x.season_id AND g.league = x.league)
    ORDER BY s.start_date NULLS LAST, s.id, x.id`, playerId)).map(x => ({
    season_id: x.season_id, season: x.season, team: x.team ? `${x.team} (${x.league})` : x.league, league: x.league, gp: x.gp, summary: true,
    ...Object.fromEntries(STAT_KEYS.map(k => [k, 0])),
    ...Object.fromEntries(Object.entries(PER_GAME).map(([col, stat]) => [stat, x[col] === null ? null : x[col] * x.gp])),
  }));
  return [...await boxScorePast(db, playerId), ...summaries];
}

function boxScorePast(db, playerId) {
  return db.all(`SELECT s.id AS season_id, s.name AS season, t.name AS team, t.league, COUNT(*)::int AS gp,
      ${STAT_KEYS.map(k => `COALESCE(SUM(b.${k}), 0)::int AS ${k}`).join(', ')}
    FROM past_box_scores b
    JOIN past_people p ON p.id = b.person_id
    JOIN past_teams t ON t.id = b.team_id
    JOIN past_seasons s ON s.id = p.season_id
    WHERE p.player_id = ?
    GROUP BY s.id, t.id ORDER BY s.start_date NULLS LAST, s.id, t.name`, playerId);
}
