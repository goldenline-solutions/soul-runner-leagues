// Past Seasons: a finished season imported from another site (src/pastseason.js). Standings,
// player leaders, every game with its box score, and the teams. Read-only.
import { store, esc, api, $, ratio, signed, gameWinner } from './core.js';

const KEYS = ['pts', 'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'fgm', 'fga', 'tpm', 'tpa', 'ftm', 'fta'];
const TABS = [['standings', 'Standings'], ['leaders', 'Player Stats'], ['games', 'Games'], ['teams', 'Teams']];
const STAGE_NAMES = { quarterfinal: 'Quarterfinals', semifinal: 'Semifinals', final: 'Finals', other: 'Other games' };
// [sort key, heading, title, value from a leader row]
const LEADER_COLS = [
  ['gp', 'GP', 'Games played', r => r.gp],
  ['ppg', 'PTS', 'Points per game', r => r.pts / r.gp],
  ['rpg', 'REB', 'Rebounds per game', r => r.reb / r.gp],
  ['apg', 'AST', 'Assists per game', r => r.ast / r.gp],
  ['spg', 'STL', 'Steals per game', r => r.stl / r.gp],
  ['bpg', 'BLK', 'Blocks per game', r => r.blk / r.gp],
  ['topg', 'TO', 'Turnovers per game', r => r.tov / r.gp],
  ['fg', 'FG%', 'Field goal percentage', r => (r.fga ? r.fgm / r.fga : -1)],
  ['tp', '3P%', '3-point percentage', r => (r.tpa ? r.tpm / r.tpa : -1)],
  ['ft', 'FT%', 'Free throw percentage', r => (r.fta ? r.ftm / r.fta : -1)],
];

let cache = null; // the last season loaded, so switching tabs does not fetch it again

const wrap = table => `<div class="table-wrap">${table}</div>`;
const dash = v => (v === null || v === undefined ? '—' : v);
const pair = (made, tried) => (made === null && tried === null ? '—' : `${dash(made)}/${dash(tried)}`);

export function history() {
  return '<div class="panel" id="historyPanel"><p class="muted">Loading season…</p></div>';
}

history.after = async (el, id, query) => {
  const panel = $('#historyPanel', el);
  const seasons = store.data.past_seasons || [];
  if (!seasons.length) {
    panel.innerHTML = '<h2>Past Seasons</h2><p>No past season has been added yet.</p>';
    return;
  }
  const sid = seasons.some(s => s.id === Number(id)) ? Number(id) : seasons[0].id;
  if (cache?.season.id !== sid || cache.stamp !== seasons.find(s => s.id === sid).imported_at) {
    cache = await api(`/api/past-seasons/${sid}`);
    cache.stamp = seasons.find(s => s.id === sid).imported_at;
  }
  const d = cache;
  const leagues = [...new Set(d.teams.map(t => t.league))];
  const li = Math.min(Math.max(Number(query.get('l')) || 0, 0), Math.max(leagues.length - 1, 0));
  const league = leagues[li];
  const tab = TABS.some(t => t[0] === query.get('tab')) ? query.get('tab') : 'standings';
  const link = (over = {}) => {
    const q = { l: li, tab, ...over };
    return `#history/${over.season ?? sid}?l=${q.l}&tab=${q.tab}${q.sort ? `&sort=${q.sort}` : ''}`;
  };
  const view = { d, league, link, sort: query.get('sort') || 'ppg' };
  const s = d.season;
  const dates = s.start_date && s.end_date ? `${s.start_date.slice(0, 4)}${s.end_date.slice(0, 4) !== s.start_date.slice(0, 4) ? `–${s.end_date.slice(0, 4)}` : ''}` : '';
  const awards = s.awards.filter(a => !a.league || a.league === league);
  panel.innerHTML = `
    <div class="section-head"><div><p class="eyebrow">PAST SEASON${s.video_game ? ` · ${esc(s.video_game.toUpperCase())}` : ''}${dates ? ` · ${dates}` : ''}</p><h2>${esc(s.name)}</h2></div>
      ${seasons.length > 1 ? `<nav class="seg" aria-label="Season">${seasons.map(x => `<a href="${link({ season: x.id, l: 0 })}" ${x.id === sid ? 'class="active" aria-current="page"' : ''}>${esc(x.name)}</a>`).join('')}</nav>` : ''}</div>
    <p class="muted">A finished season, kept for the record. It has its own teams and games and does not count in the current standings or stats.</p>
    <div class="toolbar">
      ${leagues.length > 1 ? `<nav class="seg" aria-label="League">${leagues.map((l, i) => `<a href="${link({ l: i })}" ${i === li ? 'class="active" aria-current="page"' : ''}>${esc(l)}</a>`).join('')}</nav>` : ''}
      <nav class="seg" aria-label="Section">${TABS.map(([key, label]) => `<a href="${link({ tab: key })}" ${key === tab ? 'class="active" aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
    </div>
    ${awards.length && tab === 'standings' ? `<ul class="past-awards">${awards.map(a => `<li><span>${esc(a.award)}</span><strong>${esc(a.winner)}</strong></li>`).join('')}</ul>` : ''}
    ${{ standings, leaders, games, teams }[tab](view)}
    ${store.data.me.admin && s.unknowns.length ? `<details class="past-notes"><summary>Notes from the import (${s.unknowns.length}), commissioners only</summary><ul>${s.unknowns.map(u => `<li>${esc(u)}</li>`).join('')}</ul></details>` : ''}`;
};

const person = (d, id) => {
  const p = d.people.find(x => x.id === id);
  return p?.player_id ? `<a href="#player/${p.player_id}">${esc(p.name)}</a>` : esc(p?.name ?? '');
};
const teamOf = (d, id) => d.teams.find(t => t.id === id);

function standings({ d, league }) {
  const rows = new Map(d.teams.filter(t => t.league === league).map(t => [t.id, { team: t, w: 0, l: 0, pf: 0, pa: 0 }]));
  for (const g of d.games) {
    if (g.league !== league || g.stage !== 'regular') continue;
    const home = rows.get(g.home_team_id), away = rows.get(g.away_team_id);
    const won = gameWinner(g) === 'home' ? [home, away] : [away, home];
    won[0].w++; won[1].l++;
    home.pf += g.home_score; home.pa += g.away_score;
    away.pf += g.away_score; away.pa += g.home_score;
  }
  const pct = r => (r.w + r.l ? r.w / (r.w + r.l) : 0);
  // No games in the file for this league: the standings line the source showed for each team.
  const listed = !d.games.some(g => g.league === league && g.stage === 'regular');
  if (listed) for (const r of rows.values()) Object.assign(r, { w: r.team.wins ?? 0, l: r.team.losses ?? 0, pf: r.team.points_for ?? 0, pa: r.team.points_against ?? 0 });
  const table = [...rows.values()].sort((a, b) => pct(b) - pct(a) || (b.pf - b.pa) - (a.pf - a.pa) || a.team.name.localeCompare(b.team.name));
  if (!table.some(r => r.w + r.l)) return '<p class="muted">No regular season games in the file for this league.</p>';
  return wrap(`<table class="data-table standings"><caption>${listed ? 'Regular season, as listed by the source' : 'Regular season, by games won'}</caption>
    <thead><tr><th>#</th><th>Team</th><th class="num">W</th><th class="num">L</th><th class="num"><abbr title="Win percentage">PCT</abbr></th>
      <th class="num"><abbr title="Points scored">PF</abbr></th><th class="num"><abbr title="Points allowed">PA</abbr></th><th class="num"><abbr title="Point differential">DIFF</abbr></th></tr></thead>
    <tbody>${table.map((r, i) => `<tr><td class="rank">${i + 1}</td><td>${esc(r.team.name)}</td><td class="num">${r.w}</td><td class="num">${r.l}</td>
      <td class="num">${pct(r).toFixed(3).replace(/^0/, '')}</td><td class="num">${r.pf}</td><td class="num">${r.pa}</td><td class="num">${signed(r.pf - r.pa)}</td></tr>`).join('')}</tbody></table>`);
}

function leaders({ d, league, link, sort }) {
  const inLeague = new Set(d.games.filter(g => g.league === league).map(g => g.id));
  const rows = new Map();
  for (const l of d.lines) {
    if (!inLeague.has(l.game_id)) continue;
    const r = rows.get(l.person_id) || rows.set(l.person_id, { id: l.person_id, gp: 0, teams: new Set(), ...Object.fromEntries(KEYS.map(k => [k, 0])) }).get(l.person_id);
    r.gp++;
    r.teams.add(l.team_id);
    for (const k of KEYS) r[k] += l[k] ?? 0;
  }
  if (!rows.size) return summaryLeaders({ d, league, link, sort });
  const col = LEADER_COLS.find(c => c[0] === sort) || LEADER_COLS[1];
  const most = Math.max(...[...rows.values()].map(r => r.gp));
  const need = Math.max(1, Math.ceil(most * 0.3));
  // Players with too few games go to the bottom, so one big night does not top the list.
  const list = [...rows.values()].sort((a, b) => (b.gp >= need) - (a.gp >= need) || col[3](b) - col[3](a) || b.gp - a.gp);
  const one = n => n.toFixed(1);
  return `${wrap(`<table class="data-table"><caption>Per game, regular season and playoffs together</caption>
    <thead><tr><th>#</th><th>Player</th><th>Team</th>${LEADER_COLS.map(c => `<th class="num" ${c === col ? 'aria-sort="descending"' : ''}><a href="${link({ sort: c[0] })}" title="${c[2]}">${c[1]}</a></th>`).join('')}</tr></thead>
    <tbody>${list.map((r, i) => `<tr${r.gp < need ? ' class="past-few"' : ''}><td class="rank">${i + 1}</td><td>${person(d, r.id)}</td>
      <td>${[...r.teams].map(t => esc(teamOf(d, t).abbreviation || teamOf(d, t).name)).join(', ')}</td>
      <td class="num">${r.gp}</td><td class="num">${one(r.pts / r.gp)}</td><td class="num">${one(r.reb / r.gp)}</td><td class="num">${one(r.ast / r.gp)}</td>
      <td class="num">${one(r.stl / r.gp)}</td><td class="num">${one(r.blk / r.gp)}</td><td class="num">${one(r.tov / r.gp)}</td>
      <td class="num">${ratio(r.fgm, r.fga)}</td><td class="num">${ratio(r.tpm, r.tpa)}</td><td class="num">${ratio(r.ftm, r.fta)}</td></tr>`).join('')}</tbody></table>`)}
    <p class="muted small">Sorted by ${col[2].toLowerCase()}. Players with fewer than ${need} game${need === 1 ? '' : 's'} are listed last. A name with a link has a profile on this site.</p>`;
}

// A league with season lines but no box scores: the per-game averages as the source gave them.
function summaryLeaders({ d, league, link, sort }) {
  const rows = d.totals.filter(x => x.league === league);
  if (!rows.length) return '<p class="muted">No player stats in the file for this league.</p>';
  const cols = LEADER_COLS.slice(0, 7);
  const col = cols.find(c => c[0] === sort) || cols[1];
  const need = Math.max(1, Math.ceil(Math.max(...rows.map(r => r.gp)) * 0.3));
  const list = [...rows].sort((a, b) => (b.gp >= need) - (a.gp >= need) || (b[col[0]] ?? -1) - (a[col[0]] ?? -1) || b.gp - a.gp);
  const one = v => (v === null ? '—' : v.toFixed(1));
  return `${wrap(`<table class="data-table"><caption>Per game, regular season</caption>
    <thead><tr><th>#</th><th>Player</th><th>Team</th>${cols.map(c => `<th class="num" ${c === col ? 'aria-sort="descending"' : ''}><a href="${link({ sort: c[0] })}" title="${c[2]}">${c[1]}</a></th>`).join('')}</tr></thead>
    <tbody>${list.map((r, i) => `<tr${r.gp < need ? ' class="past-few"' : ''}><td class="rank">${i + 1}</td><td>${person(d, r.person_id)}</td><td>${esc(r.team)}</td>
      <td class="num">${r.gp}</td>${cols.slice(1).map(c => `<td class="num">${one(r[c[0]])}</td>`).join('')}</tr>`).join('')}</tbody></table>`)}
    <p class="muted small">Sorted by ${col[2].toLowerCase()}. Players with fewer than ${need} game${need === 1 ? '' : 's'} are listed last. Season averages only: this season has no game-by-game box scores here. A name with a link has a profile on this site.</p>`;
}

function boxTable(d, g, side) {
  const teamId = side === 'home' ? g.home_team_id : g.away_team_id;
  const rows = d.lines.filter(l => l.game_id === g.id && l.team_id === teamId).sort((a, b) => (b.pts ?? 0) - (a.pts ?? 0));
  if (!rows.length) return '';
  return wrap(`<table class="data-table"><caption>${esc(teamOf(d, teamId).name)}</caption>
    <thead><tr><th>Player</th>${['PTS', 'REB', 'AST', 'STL', 'BLK', 'PF', 'TO', 'FG', '3PT', 'FT'].map(h => `<th class="num">${h}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r => `<tr><td>${person(d, r.person_id)}</td><td class="num">${dash(r.pts)}</td><td class="num">${dash(r.reb)}</td><td class="num">${dash(r.ast)}</td>
      <td class="num">${dash(r.stl)}</td><td class="num">${dash(r.blk)}</td><td class="num">${dash(r.pf)}</td><td class="num">${dash(r.tov)}</td>
      <td class="num">${pair(r.fgm, r.fga)}</td><td class="num">${pair(r.tpm, r.tpa)}</td><td class="num">${pair(r.ftm, r.fta)}</td></tr>`).join('')}</tbody></table>`);
}

function games({ d, league }) {
  // Regular season by week, then the playoff rounds in order; file order inside each.
  const order = g => (g.stage === 'regular' ? g.week ?? 9000 : 10000 + ['other', 'quarterfinal', 'semifinal', 'final'].indexOf(g.stage));
  const list = d.games.filter(g => g.league === league).map((g, i) => [g, i]).sort((a, b) => order(a[0]) - order(b[0]) || a[1] - b[1]).map(x => x[0]);
  if (!list.length) return '<p class="muted">No game-by-game results were recorded for this league. See Standings and Player Stats.</p>';
  const groups = new Map();
  for (const g of list) {
    const key = g.stage === 'regular' ? (g.week ? `Week ${g.week}` : 'Regular season') : (g.stage === 'other' && g.stage_label) || STAGE_NAMES[g.stage];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  }
  const row = g => {
    const won = gameWinner(g);
    const side = s => `<span class="${won === s ? 'won' : ''}">${esc(teamOf(d, s === 'home' ? g.home_team_id : g.away_team_id).name)} <b>${s === 'home' ? g.home_score : g.away_score}</b></span>`;
    const tags = [g.game_number ? `Game ${g.game_number}` : '', g.day || '', g.overtime ? 'OT' : '', g.forfeit ? 'Forfeit' : ''].filter(Boolean).join(' · ');
    const box = boxTable(d, g, 'home') + boxTable(d, g, 'away');
    const head = `<span class="past-score">${side('away')}<i>at</i>${side('home')}</span><span class="muted small">${esc(tags)}</span>`;
    return box || g.notes
      ? `<details class="past-game"><summary>${head}</summary>${box || '<p class="muted">No player stats were recorded for this game.</p>'}${g.notes ? `<p class="muted">${esc(g.notes)}</p>` : ''}</details>`
      : `<div class="past-game past-game-plain">${head}</div>`;
  };
  return `<p class="muted small">Select a game to open its box score.</p>${[...groups].map(([name, gs]) => `<section class="past-week"><h3>${esc(name)}</h3>${gs.map(row).join('')}</section>`).join('')}`;
}

function teams({ d, league }) {
  return `<div class="past-teams">${d.teams.filter(t => t.league === league).map(t => {
    const roster = d.roster.filter(r => r.team_id === t.id);
    // No roster in the file: everyone who played a game for the team.
    const played = roster.length ? [] : [...new Set([...d.lines.filter(l => l.team_id === t.id), ...d.totals.filter(x => x.league === league && x.team === t.name)].map(l => l.person_id))];
    return `<article class="reg-card"><h3>${esc(t.name)}</h3>
      ${t.owner ? `<p class="muted small">Owner: ${esc(t.owner)}</p>` : ''}${t.captains.length ? `<p class="muted small">Captain${t.captains.length === 1 ? '' : 's'}: ${t.captains.map(esc).join(', ')}</p>` : ''}
      ${roster.length || played.length ? `<ul>${roster.map(r => `<li>${person(d, r.person_id)}${r.position ? ` <span class="muted small">${esc(r.position)}</span>` : ''}</li>`).join('')}${played.map(id => `<li>${person(d, id)}</li>`).join('')}</ul>`
    : '<p class="muted">No players listed.</p>'}</article>`;
  }).join('')}</div>`;
}
