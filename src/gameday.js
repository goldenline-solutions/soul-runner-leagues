// Game day previews for Discord. On the day a matchup is scheduled, the bot posts a short piece to
// build it up: where both teams stand, their form, the earlier meeting, and each side's leading
// scorer. previewFacts() gathers that from the database; an OpenAI model writes the headline and
// blurb from it. Without OPENAI_API_KEY, or when the model fails, a plain one is written here.
// As in src/gamenews.js, player names never go to the model: players are P1, P2 and the real tags
// are put back here.
import { gameWinner } from './league.js';
import { stats, rateLimit } from './api.js';
import { askModel, cleanText } from './archetype.js';
import { standings, escapeMd } from './gamenews.js';
import { derive } from '../public/js/profile.js';
import { getSeries, roundName, SERIES_HOURS } from './schedule.js';
import { HOUR, zoned } from './tz.js';

const HOURLY_LIMIT = 60;
const HEADLINE_MAX = 90, BLURB_MAX = 600;
const NIGHT_HOURS = 5;   // a game before 5 am belongs to the evening before

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['headline', 'blurb'],
  properties: {
    headline: { type: 'string', description: `One line, at most ${HEADLINE_MAX} characters, with both team names` },
    blurb: { type: 'string', description: '2 to 3 sentences that build up the matchup from the facts given' },
  },
};

const one = n => Number(n.toFixed(1));
const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
const unix = d => Math.floor(new Date(d).getTime() / 1000);

// Everything a preview can say about one matchup, as plain data.
export async function previewFacts(db, seriesId) {
  const s = await getSeries(db, seriesId);
  const ranked = await standings(db, s.league_id);
  const games = await db.all(`SELECT x.id, x.stage, x.label, x.home_team_id, x.away_team_id, w.number AS week, g.home_score, g.away_score, g.forfeit
    FROM series x JOIN games g ON g.series_id = x.id LEFT JOIN weeks w ON w.id = x.week_id
    WHERE x.league_id = ? ORDER BY w.number NULLS LAST, x.id, g.game_number`, s.league_id);
  // One entry per matchup with at least one game, in the order they were played.
  const played = [];
  for (const g of games) {
    let m = played.at(-1);
    if (m?.id !== g.id) played.push(m = { ...g, home: 0, away: 0 });
    m[gameWinner(g)]++;
  }
  for (const m of played) m.winner = m.home >= 2 ? m.home_team_id : m.away >= 2 ? m.away_team_id : null;
  const season = await stats(db, { league: s.league_id, phase: 'all' });
  const streams = new Map((await db.all('SELECT id, stream_url, discord_role_id FROM teams WHERE id IN (?, ?)', s.home_team_id, s.away_team_id)).map(t => [t.id, t]));

  const side = (teamId, team, token) => {
    const i = ranked.findIndex(r => r.id === teamId), r = ranked[i];
    const results = played.filter(m => m.winner && m.id !== s.id && (m.home_team_id === teamId || m.away_team_id === teamId)).map(m => m.winner === teamId);
    let run = 0;
    for (let k = results.length - 1; k >= 0 && results[k] === results.at(-1); k--) run++;
    const top = season.filter(p => p.team_id === teamId && p.gp >= 1).map(p => ({ p, d: derive(p) })).sort((a, b) => b.d.ppg - a.d.ppg || a.p.player_id - b.p.player_id)[0];
    return {
      team, place: r ? i + 1 : null, of: ranked.length, matchups: r ? `${r.sw}-${r.sl}` : '0-0', games: r ? `${r.w}-${r.l}` : '0-0',
      point_diff: r?.diff ?? 0, games_played: r?.gp ?? 0,
      streak: run >= 2 ? `${results.at(-1) ? 'won' : 'lost'} ${run} matchups in a row` : null,
      top: top ? { token, tag: top.p.tag, games: top.p.gp, ppg: one(top.d.ppg), rpg: one(top.d.rpg), apg: one(top.d.apg) } : null,
      stream: streams.get(teamId)?.stream_url || '', role_id: streams.get(teamId)?.discord_role_id || '',
    };
  };
  const home = side(s.home_team_id, s.home_team, 'P1'), away = side(s.away_team_id, s.away_team, 'P2');
  const name = id => (id === s.home_team_id ? s.home_team : s.away_team);

  const meetings = played.filter(m => m.id !== s.id && m.winner
    && [m.home_team_id, m.away_team_id].includes(s.home_team_id) && [m.home_team_id, m.away_team_id].includes(s.away_team_id))
    .map(m => ({ round: roundName(m), winner: name(m.winner), score: `${Math.max(m.home, m.away)}-${Math.min(m.home, m.away)}` }));
  const now = played.find(m => m.id === s.id);
  const playoffs = s.stage !== 'regular';

  const notes = [];
  if (playoffs) notes.push('playoff matchup: the loser is out');
  if (now) notes.push(now.home === now.away ? `the matchup is tied ${now.home}-${now.away}` : `${now.home > now.away ? s.home_team : s.away_team} lead the matchup ${Math.max(now.home, now.away)}-${Math.min(now.home, now.away)}`);
  if (!playoffs && home.place && away.place && Math.max(home.place, away.place) <= 2 && home.games_played && away.games_played) notes.push(`first against second in the ${s.league}`);
  const unbeaten = t => t.games_played > 0 && t.matchups.endsWith('-0') && !t.matchups.startsWith('0-');
  if (unbeaten(home) && unbeaten(away)) notes.push('both teams are unbeaten in matchups');
  else for (const t of [home, away]) if (unbeaten(t)) notes.push(`${t.team} are unbeaten in matchups`);
  for (const t of [home, away]) if (t.streak) notes.push(`${t.team} have ${t.streak}`);
  if (meetings.length) notes.push(`${meetings.at(-1).winner} won their last meeting ${meetings.at(-1).score} (${meetings.at(-1).round})`);
  else if (!playoffs && (home.games_played || away.games_played)) notes.push('first meeting of the season');
  if (!home.games_played && !away.games_played) notes.push('first games of the season for both teams');

  return {
    series_id: s.id, league_id: s.league_id, league: s.league, round: roundName(s), playoffs, scheduled_at: s.scheduled_at,
    home, away, meetings, notes,
  };
}

const standing = t => (t.games_played ? `${ordinal(t.place)} of ${t.of}, ${t.matchups} in matchups` : 'yet to play');

function plainPreview(f) {
  const out = [`${f.home.team} (${standing(f.home)}) meet ${f.away.team} (${standing(f.away)}) in a best-of-three, ${f.league} ${f.round}.`];
  if (f.notes.length) out.push(`${f.notes.slice(0, 2).map((n, i) => (i ? n : n[0].toUpperCase() + n.slice(1))).join('; ')}.`);
  const [a, b] = [f.home, f.away];
  if (a.top && b.top) out.push(`${a.top.token} leads ${a.team} at ${a.top.ppg} points a game; ${b.top.token} answers for ${b.team} with ${b.top.ppg}.`);
  else if (a.top || b.top) { const t = a.top ? a : b; out.push(`${t.top.token} leads ${t.team} at ${t.top.ppg} points a game.`); }
  return { headline: `${f.home.team} vs ${f.away.team}`, blurb: out.join(' ') };
}

function prompt(f) {
  const strip = ({ stream, role_id, top, ...t }) => ({ ...t, leading_scorer: top && { name: top.token, games: top.games, points_per_game: top.ppg, rebounds_per_game: top.rpg, assists_per_game: top.apg } });
  const data = { league: f.league, round: f.round, playoffs: f.playoffs, home: strip(f.home), away: strip(f.away), earlier_meetings_this_season: f.meetings, notes: f.notes };
  return `You write short game day previews for the Discord channel of a competitive NBA 2K league. Every matchup is a best-of-three series played in one sitting.

Write a headline and a blurb that build up the matchup below, to be posted on the day it is played.
- Headline: one line, at most ${HEADLINE_MAX} characters, naming both teams.
- Blurb: 2 to 3 sentences, at most ${BLURB_MAX - 100} characters. Say what is at stake using the standings, the form, the earlier meeting and the leading scorers.
- Players are named P1 and P2: use those names exactly as written. Use the team names as given.
- Use only the facts given. Do not predict a winner or a score, and do not invent injuries, quotes, rivalries or history.
- Do not mention the day or the time: it is shown next to your text.
- Sports-desk tone, lively, a little hype. No emoji, no hashtags, no markdown.

Matchup:
${JSON.stringify(data, null, 1)}`;
}

// { facts, headline, blurb, ai } for one scheduled matchup. The text has real player tags, in bold.
export async function gamePreview(db, cfg, seriesId, fetchImpl = fetch) {
  const facts = await previewFacts(db, seriesId);
  let words = plainPreview(facts), ai = false;
  if (cfg?.apiKey && await rateLimit(db, 'gamepreview', HOURLY_LIMIT, 3600)) {
    try {
      const out = await askModel(cfg, prompt(facts), fetchImpl, { name: 'GamePreview', schema: SCHEMA, temperature: 0.8 });
      const headline = cleanText(out.headline, HEADLINE_MAX), blurb = cleanText(out.blurb, BLURB_MAX);
      if (headline.length >= 5 && blurb.length >= 40) { words = { headline, blurb }; ai = true; }
    } catch (err) {
      console.error(`Game preview failed for matchup ${seriesId}: ${err.message}`);
    }
  }
  const tags = { P1: facts.home.top?.tag, P2: facts.away.top?.tag };
  const names = s => escapeMd(s).replace(/\bP([12])\b/g, m => (tags[m] ? `**${escapeMd(tags[m])}**` : m));
  return { facts, headline: names(words.headline).replace(/\*\*/g, ''), blurb: names(words.blurb), ai };
}

// The Discord embed for a preview. The time is a Discord timestamp, so everyone reads it in their own time zone.
export function previewEmbed(preview, { siteUrl = '' } = {}) {
  const f = preview.facts, site = siteUrl.replace(/\/$/, ''), t = unix(f.scheduled_at);
  const line = x => `**${escapeMd(x.team)}**: ${standing(x)}${x.games_played ? ` (${x.games} in games)` : ''}`;
  const fields = [
    { name: 'Tip-off', value: `<t:${t}:F> (<t:${t}:R>)` },
    { name: 'Standings', value: `${line(f.home)}\n${line(f.away)}` },
  ];
  const watch = [f.home, f.away].filter(x => x.top).map(x => `**${escapeMd(x.top.tag)}** (${escapeMd(x.team)}): ${x.top.ppg} PPG, ${x.top.rpg} RPG, ${x.top.apg} APG`);
  if (watch.length) fields.push({ name: 'Players to watch', value: watch.join('\n').slice(0, 1024) });
  const streams = [f.home, f.away].filter(x => /^https?:\/\//.test(x.stream)).map(x => `[${escapeMd(x.team)}](${x.stream})`);
  if (streams.length) fields.push({ name: 'Watch live', value: streams.join(' · ').slice(0, 1024) });
  return {
    title: `${f.home.team} vs ${f.away.team}`.slice(0, 256),
    description: `**${preview.headline}**\n${preview.blurb}`.slice(0, 2000),
    fields, color: 0x00cfff,
    footer: { text: `${f.league} · ${f.round} · Best of 3` },
    ...(site ? { url: `${site}/#${f.league_id === 'affiliate' ? 'gleagueSchedule' : 'schedule'}` } : {}),
  };
}

// ---------- what is due ----------

// The league-time day a game belongs to: one that starts before 5 am counts for the evening before.
const gameDay = (date, tz) => zoned(new Date(new Date(date).getTime() - NIGHT_HOURS * HOUR), tz).day;

// Matchups played today (league time) that have no preview yet. Nothing is due before `hour`
// o'clock; after it, a matchup scheduled later the same day is due at once. A matchup moved to
// another time counts as new.
export async function previewsDue(db, { tz, hour = 10, now = new Date() }) {
  const z = zoned(now, tz);
  if (z.hour >= NIGHT_HOURS && z.hour < hour) return [];
  const today = gameDay(now, tz);
  const rows = await db.all(`SELECT id, scheduled_at FROM series WHERE scheduled_at IS NOT NULL AND home_team_id IS NOT NULL AND away_team_id IS NOT NULL
    AND hype_posted_for IS DISTINCT FROM scheduled_at AND scheduled_at > ?::timestamptz AND scheduled_at < ?::timestamptz ORDER BY scheduled_at, id`,
  new Date(now.getTime() - HOUR).toISOString(), new Date(now.getTime() + 30 * HOUR).toISOString());
  return rows.filter(r => gameDay(r.scheduled_at, tz) === today);
}
export const markPreviewPosted = (db, id, scheduledAt) => db.run('UPDATE series SET hype_posted_for = ?::timestamptz WHERE id = ?', new Date(scheduledAt).toISOString(), id);

// Matchups starting within `minutes` that have had no "starting soon" reminder for that time.
export const remindersDue = (db, { minutes = 30, now = new Date() } = {}) => db.all(`SELECT s.id, s.league_id, s.scheduled_at, th.name AS home_team, ta.name AS away_team,
    th.discord_role_id AS home_role, ta.discord_role_id AS away_role
  FROM series s JOIN teams th ON th.id = s.home_team_id JOIN teams ta ON ta.id = s.away_team_id
  WHERE s.scheduled_at > ?::timestamptz AND s.scheduled_at <= ?::timestamptz AND s.reminded_for IS DISTINCT FROM s.scheduled_at ORDER BY s.scheduled_at`,
now.toISOString(), new Date(now.getTime() + minutes * 60e3).toISOString());
export const markReminded = (db, id, scheduledAt) => db.run('UPDATE series SET reminded_for = ?::timestamptz WHERE id = ?', new Date(scheduledAt).toISOString(), id);

export { SERIES_HOURS };
