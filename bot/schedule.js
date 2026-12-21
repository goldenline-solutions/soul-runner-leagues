// Scheduling in Discord (rules: src/schedule.js; game day previews: src/gameday.js).
//
//   /schedule request   an owner or captain asks the other team for a game time. The time option
//                       suggests the times that suit both rosters; any typed time works too.
//   /schedule times     the best times for a matchup, with how many players each team has free
//   /schedule upcoming  game times already agreed
//   /schedule availability   where players fill in their week (the site)
//   /schedule set, clear, setup, preview, nudge   commissioners
//
// Every request, made here or on the site, is posted in the scheduling channel with the other
// team's owners and captains pinged and Accept / Deny / Suggest another time buttons. The card is
// edited when the request is answered, wherever it was answered. On the day of a game the bot
// posts a preview in the game day channel, and a reminder shortly before tip-off. A couple of
// days before each weekend it reminds players who have not filled in their availability.
import { UserError } from '../src/league.js';
import * as schedule from '../src/schedule.js';
import * as gameday from '../src/gameday.js';
import { savedRoles } from '../src/roster.js';
import { escapeMd } from '../src/gamenews.js';
import { parseWhen, formatWhen } from '../src/tz.js';
import { EPHEMERAL, isCommissioner, replyError, logOnce, clearLog, cachedSetting, saveSetting } from './util.js';

const TICK_MS = 15_000;
const NUDGE_CHECK_MS = 10 * 60_000; // how often the timer looks whether the weekly nudge is due
const PREFIX = 'sched:';
const CHANNELS_KEY = 'schedule_channels';
const REMIND_MINUTES = 30;
const NUDGE_KEY = 'schedule_nudged_week';

// League ids are fixed by the seed (src/seed.js); 'affiliate' is the G-League.
export const LEAGUE_CHOICES = [{ name: 'Premier League', value: 'premier' }, { name: 'G-League', value: 'affiliate' }];

const sub = (name, description, options = []) => ({ type: 1, name, description, options });
const MATCHUP = { type: 3, name: 'matchup', description: 'The matchup', required: true, autocomplete: true };
const TIME = { type: 3, name: 'time', description: 'Pick a suggested time, or type one: "sat 8pm", "12/6 9:30pm" (league time)', required: true, autocomplete: true };

export const commands = [{
  contexts: [0], integration_types: [0], type: 1, name: 'schedule', description: 'Game times: availability, requests and the schedule',
  options: [
    sub('request', 'Owners and captains: ask the other team for a game time', [MATCHUP, TIME,
      { type: 3, name: 'message', description: 'A short note for the other team', max_length: 300 },
      { type: 3, name: 'team', description: 'Only needed when you run both teams or are a commissioner: the team asking', autocomplete: true }]),
    sub('times', 'The best times for a matchup, from both rosters\' availability', [MATCHUP]),
    sub('upcoming', 'Game times that are set'),
    sub('availability', 'Where to fill in when you can play'),
    sub('set', 'Commissioners: set a matchup\'s game time directly', [MATCHUP, TIME]),
    sub('clear', 'Commissioners: remove a matchup\'s game time', [MATCHUP]),
    sub('setup', 'Commissioners: choose the channels for requests and game day posts', [
      { type: 7, name: 'requests', description: 'Channel for game time requests', channel_types: [0, 5] },
      { type: 7, name: 'gameday', description: 'Channel for game day previews and reminders', channel_types: [0, 5] },
      { type: 3, name: 'league', description: 'Set these channels for one league only (leave out for both)', choices: LEAGUE_CHOICES },
    ]),
    sub('preview', 'Commissioners: post the game day previews now (for testing)'),
    sub('nudge', 'Commissioners: remind players who have not filled in their availability, now'),
  ],
}];

const unix = d => Math.floor(new Date(d).getTime() / 1000);
const stamp = d => `<t:${unix(d)}:F>`;
const button = (id, text, style) => ({ type: 2, custom_id: PREFIX + id, label: text, style }); // 1 blue, 2 grey, 3 green, 4 red
const row = (...components) => ({ type: 1, components });
const quiet = (i, content, extra = {}) => i.reply({ content, flags: EPHEMERAL, allowedMentions: { parse: [] }, ...extra });
const site = ctx => (ctx.siteUrl || '').replace(/\/$/, '');
const tzOf = ctx => ctx.leagueTz || schedule.DEFAULT_TZ;
const matchupName = s => `${s.home_team} vs ${s.away_team}`;

// ---------- who is asking ----------

async function roleIds(ctx) {
  const saved = await savedRoles(ctx.db);
  return {
    commissioner: ctx.commissionerRoleId || saved.commissioner || '', owner: ctx.ownerRoleId || saved.owner || '', captain: ctx.captainRoleId || saved.captain || '',
  };
}

// The actor src/schedule.js expects. teams: the teams whose role this member holds together with
// the Owner or Captain role; owners and captains set with /roster staff are found in the database.
export async function actorOf(i, ctx) {
  const held = i.member?.roles?.cache, ids = await roleIds(ctx);
  const has = id => Boolean(id && held?.has(id));
  const teams = has(ids.owner) || has(ids.captain)
    ? (await ctx.db.all('SELECT id, discord_role_id FROM teams WHERE discord_role_id IS NOT NULL')).filter(t => held.has(t.discord_role_id)).map(t => t.id)
    : [];
  return {
    commissioner: await isCommissioner(i, ctx),
    discordId: i.user.id, name: i.member?.displayName ?? i.user.username, teams,
  };
}

function mustBeCommissioner(actor) {
  if (!actor.commissioner) throw new UserError('Only commissioners can do that.', 403);
}

// ---------- channels ----------

// { requests, gameday } for a league: the league's own channels (/schedule setup with league:),
// else the general ones from .env or /schedule setup. Game day posts fall back to the requests channel.
export async function channels(ctx, leagueId = null) {
  const saved = (await cachedSetting(ctx.db, CHANNELS_KEY)) ?? {};
  const own = (leagueId && saved.leagues?.[leagueId]) || {};
  const general = ctx.scheduleChannelId || saved.requests || '';
  return {
    requests: own.requests || general,
    gameday: own.gameday || ctx.gameDayChannelId || saved.gameday || own.requests || general,
  };
}

// ---------- the request card ----------

const STATUS_LINE = {
  accepted: r => `✅ **Accepted** by ${escapeMd(r.responded_by_name)}. Game time: ${stamp(r.proposed_at)}.`,
  denied: r => `❌ **Denied** by ${escapeMd(r.responded_by_name)}.${r.response_note ? `\n> ${escapeMd(r.response_note)}` : ''}`,
  countered: r => `↩️ ${escapeMd(r.responded_by_name)} suggested another time (see the newer request).`,
  cancelled: r => `Cancelled by ${escapeMd(r.responded_by_name)}.`,
  expired: () => 'Expired: the time passed with no answer.',
  superseded: () => 'Closed: replaced by a newer request or game time.',
};

// r: a schedule_requests row from src/schedule.js. pings: Discord ids of the asked team's owners
// and captains; roleId: that team's role, pinged when it has no staff set.
export function requestPayload(r, { pings = [], roleId = '', counts = null, siteUrl = '' } = {}) {
  const round = r.stage === 'regular' && r.week ? `Weekend ${String(r.week).padStart(2, '0')}` : r.label || 'Playoffs';
  const lines = [`**${escapeMd(r.from_team)}** ${r.counter_of ? 'suggest another time to play' : 'want to play'} **${escapeMd(r.to_team)}**:`,
    `### ${stamp(r.proposed_at)}`, `<t:${unix(r.proposed_at)}:R> · best of 3, played back to back`];
  if (r.message) lines.push(`> ${escapeMd(r.message)}`);
  if (counts) lines.push(`Players free then: ${escapeMd(r.from_team)} ${counts.from} of ${counts.from_roster} · ${escapeMd(r.to_team)} ${counts.to} of ${counts.to_roster}`);
  const open = r.status === 'pending';
  if (!open) lines.push('', STATUS_LINE[r.status]?.(r) ?? r.status);
  const embed = {
    title: `Game time request · ${r.league} ${round}`.slice(0, 256),
    description: lines.join('\n').slice(0, 4000),
    color: { pending: 0x00cfff, accepted: 0x7dffb2, denied: 0xff9d9d }[r.status] ?? 0x7f9fb2,
    footer: { text: `Asked by ${r.created_by_name}${r.source === 'site' ? ' on the website' : ''} · request #${r.id}` },
    ...(siteUrl ? { url: `${siteUrl.replace(/\/$/, '')}/#scheduling` } : {}),
  };
  const who = pings.length ? pings.map(id => `<@${id}>`).join(' ') : roleId ? `<@&${roleId}>` : '';
  return {
    content: open ? `${who} ${escapeMd(r.to_team)}: accept, deny, or suggest another time.`.trim() : '',
    embeds: [embed],
    components: open ? [row(button(`accept:${r.id}`, 'Accept', 3), button(`deny:${r.id}`, 'Deny', 4), button(`counter:${r.id}`, 'Suggest another time', 2))] : [],
    allowedMentions: open ? { users: pings, roles: !pings.length && roleId ? [roleId] : [] } : { parse: [] },
  };
}

// How many players each side has free at the requested time (null when nobody has filled in a week).
async function countsFor(ctx, r) {
  try {
    const s = await schedule.getSeries(ctx.db, r.series_id);
    const c = await schedule.freeCounts(ctx.db, s, r.proposed_at);
    if (!(c.home.submitted + c.away.submitted)) return null;
    const from = r.from_team_id === s.home_team_id ? 'home' : 'away', to = from === 'home' ? 'away' : 'home';
    return { from: c[from].yes, from_roster: c[from].roster, to: c[to].yes, to_roster: c[to].roster };
  } catch {
    return null;
  }
}

// ---------- choices ----------

async function matchupChoices(i, ctx, typed) {
  const actor = await actorOf(i, ctx);
  const subcommand = i.options.getSubcommand();
  let teams = await schedule.schedulingTeams(ctx.db, actor);
  // Commissioners (and anyone just looking at times or the commissioner commands) see every team.
  if (!teams.length || ['set', 'clear'].includes(subcommand)) teams = (await ctx.db.all('SELECT id FROM teams')).map(t => t.id);
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const list = await schedule.openMatchups(ctx.db, teams, { tz: tzOf(ctx), limit: 400 });
  return list.map(s => ({ s, label: `${schedule.roundName(s)} · ${matchupName(s)} (${s.league})` }))
    .filter(x => words.every(w => x.label.toLowerCase().includes(w))).slice(0, 25)
    .map(x => ({ name: x.label.slice(0, 100), value: String(x.s.id) }));
}

async function timeChoices(i, ctx, typed) {
  const seriesId = Number(i.options.getString('matchup'));
  const tz = tzOf(ctx), out = [];
  const parsed = typed ? parseWhen(typed, tz) : null;
  if (parsed) out.push({ name: `${formatWhen(parsed, tz)} (what you typed)`.slice(0, 100), value: parsed.toISOString() });
  if (Number.isInteger(seriesId) && seriesId > 0) {
    const rec = await schedule.recommendedTimes(ctx.db, seriesId, { tz, limit: 8 }).catch(() => null);
    for (const t of rec?.times ?? []) {
      out.push({
        name: `${formatWhen(t.at, tz)} · ${rec.series.home_team} ${t.home}/${t.home_roster} · ${rec.series.away_team} ${t.away}/${t.away_roster}${t.full ? ' ✓' : ''}`.slice(0, 100),
        value: t.at,
      });
    }
  }
  return out.slice(0, 25);
}

// The two teams of the chosen matchup, for the team option of /schedule request.
async function teamChoices(i, ctx, typed) {
  const seriesId = Number(i.options.getString('matchup'));
  const s = Number.isInteger(seriesId) && seriesId > 0 ? await schedule.getSeries(ctx.db, seriesId).catch(() => null) : null;
  const teams = s ? [[s.home_team_id, s.home_team], [s.away_team_id, s.away_team]]
    : (await ctx.db.all('SELECT id, name FROM teams WHERE name ILIKE ? ORDER BY name LIMIT 25', `%${typed}%`)).map(t => [t.id, t.name]);
  return teams.filter(([, name]) => String(name).toLowerCase().includes(typed.toLowerCase())).map(([id, name]) => ({ name: String(name).slice(0, 100), value: String(id) }));
}

function readTime(i, ctx) {
  const when = parseWhen(i.options.getString('time'), tzOf(ctx));
  if (!when) throw new UserError('I could not read that time. Pick a suggestion, or type something like `sat 8pm` or `12/6 9:30pm` (league time).');
  return when;
}
const seriesOption = i => {
  const n = Number(i.options.getString('matchup'));
  if (!Number.isInteger(n) || n < 1) throw new UserError('Pick the matchup from the list.');
  return n;
};

// ---------- commands, buttons, forms ----------

const ACTIONS = {
  'schedule request': async (i, ctx, actor) => {
    const teamId = Number(i.options.getString('team')) || null; // autocomplete sends the team id
    const r = await schedule.createRequest(ctx.db, { seriesId: seriesOption(i), teamId, at: readTime(i, ctx), message: i.options.getString('message') ?? '', actor, source: 'discord' })
      .catch(err => { throw err instanceof UserError && err.message === 'Say which team you are asking for.' ? new UserError('Say which team you are asking for: run it again and fill in the `team` option.') : err; });
    const { requests } = await channels(ctx, r.league_id);
    await quiet(i, `Asked **${escapeMd(r.to_team)}** for ${stamp(r.proposed_at)}. ${requests ? `The request is in <#${requests}>.` : 'No scheduling channel is set yet (a commissioner runs `/schedule setup`), so they will see it on the website.'}`);
  },
  'schedule times': async (i, ctx) => {
    const rec = await schedule.recommendedTimes(ctx.db, seriesOption(i), { tz: tzOf(ctx) });
    const s = rec.series, missing = (rec.home.roster - rec.home.submitted) + (rec.away.roster - rec.away.submitted);
    const lines = rec.times.map((t, n) => `${n + 1}. ${stamp(t.at)} · ${escapeMd(s.home_team)} ${t.home}/${t.home_roster} · ${escapeMd(s.away_team)} ${t.away}/${t.away_roster}${t.full ? ' ✅' : ''}`);
    await quiet(i, [
      `**${escapeMd(matchupName(s))}** · ${s.league} ${schedule.roundName(s)}${s.scheduled_at ? `\nGame time set: ${stamp(s.scheduled_at)}` : ''}`,
      lines.length ? `Best times (players free of each roster; ✅ = a full five on both sides):\n${lines.join('\n')}` : 'No times to suggest yet: nobody on either roster has filled in their availability.',
      missing ? `${missing} player${missing === 1 ? ' has' : 's have'} not filled in availability yet.${site(ctx) ? ` They do it here: ${site(ctx)}/#scheduling` : ''}` : '',
      'Ask for one with `/schedule request`.',
    ].filter(Boolean).join('\n\n'));
  },
  'schedule upcoming': async (i, ctx) => {
    const games = await schedule.upcomingGames(ctx.db, { limit: 20 });
    await quiet(i, games.length
      ? `**Game times**\n${games.map(s => `${stamp(s.scheduled_at)} · **${escapeMd(matchupName(s))}** · ${s.league} ${schedule.roundName(s)}`).join('\n')}`
      : 'No game times are set yet.');
  },
  'schedule availability': async (i, ctx) => {
    const mine = await ctx.db.get(`SELECT a.updated_at FROM players p LEFT JOIN player_availability a ON a.player_id = p.id WHERE p.discord_id = ?`, i.user.id);
    const where = site(ctx) ? `${site(ctx)}/#scheduling` : 'the Scheduling page of the league website';
    const claim = site(ctx) ? `${site(ctx)}/#claim` : 'the league website';
    await quiet(i, !mine ? `Log in with Discord on the site and claim your player profile first: ${claim}\nThen fill in when you can play on the Scheduling page.`
      : mine.updated_at ? `Your availability was last saved <t:${unix(mine.updated_at)}:R>. Change it here: ${where}`
        : `You have not filled in when you can play yet. It takes a minute: ${where}`);
  },
  'schedule set': async (i, ctx, actor) => {
    mustBeCommissioner(actor);
    const s = await schedule.setSeriesTime(ctx.db, seriesOption(i), readTime(i, ctx));
    await quiet(i, `**${escapeMd(matchupName(s))}** is set for ${stamp(s.scheduled_at)}.`);
  },
  'schedule clear': async (i, ctx, actor) => {
    mustBeCommissioner(actor);
    const s = await schedule.setSeriesTime(ctx.db, seriesOption(i), null);
    await quiet(i, `**${escapeMd(matchupName(s))}** has no game time now.`);
  },
  'schedule setup': async (i, ctx, actor) => {
    mustBeCommissioner(actor);
    const row = await ctx.db.get('SELECT value FROM settings WHERE key = ?', CHANNELS_KEY); // fresh, not the cached copy
    const saved = row ? JSON.parse(row.value) : {};
    const requests = i.options.getChannel('requests'), gameDay = i.options.getChannel('gameday');
    const league = LEAGUE_CHOICES.find(l => l.value === i.options.getString('league'));
    // With league: the channels are that league's own. Without: the general ones, for every league that has none of its own.
    const target = league ? ((saved.leagues ??= {})[league.value] ??= {}) : saved;
    if (requests) target.requests = requests.id;
    if (gameDay) target.gameday = gameDay.id;
    if (requests || gameDay) await saveSetting(ctx.db, CHANNELS_KEY, saved);
    const show = id => (id ? `<#${id}>` : 'not set');
    const lines = [];
    for (const l of LEAGUE_CHOICES) {
      const c = await channels(ctx, l.value);
      lines.push(`**${l.name}** · requests: ${show(c.requests)} · game day previews and reminders: ${show(c.gameday)}`);
    }
    await quiet(i, lines.join('\n')
      + '\nTo give a league its own channels, run this command with `league:`. Without it, the channels are for both leagues.'
      + `\nLeague time zone: ${tzOf(ctx)} · previews post at ${ctx.gameDayHour ?? 10}:00.`
      + '\nThe bot needs View Channel, Send Messages and Embed Links in both.');
  },
  'schedule preview': async (i, ctx, actor) => {
    mustBeCommissioner(actor);
    await i.deferReply({ flags: EPHEMERAL });
    const posted = await postPreviews(i.client, ctx, { force: true });
    await i.editReply({ content: posted === null ? 'No game day channel is set. Run `/schedule setup` first.' : posted ? `Posted ${posted} preview${posted === 1 ? '' : 's'}.` : 'No matchup has a game time in the next 30 hours.' });
  },
  'schedule nudge': async (i, ctx, actor) => {
    mustBeCommissioner(actor);
    await i.deferReply({ flags: EPHEMERAL });
    const n = await postNudge(i.client, ctx, { force: true });
    await i.editReply({ content: n === null ? 'No scheduling channel is set. Run `/schedule setup` first.' : n ? `Reminded ${n} player${n === 1 ? '' : 's'}.` : 'Nobody to remind: no weekend is coming up, or everyone playing in it has filled in their week.' });
  },

  accept: async (i, ctx, actor, requestId) => {
    const r = await schedule.respondRequest(ctx.db, { requestId: Number(requestId), action: 'accept', actor });
    await quiet(i, `Accepted. **${escapeMd(r.from_team)} vs ${escapeMd(r.to_team)}** is set for ${stamp(r.proposed_at)}.`);
  },
  // Deny opens a small form, so a reason can go back with it.
  deny: (i, ctx, actor, requestId) => i.showModal({
    custom_id: `${PREFIX}denyform:${requestId}`, title: 'Deny this game time',
    components: [row({ type: 4, custom_id: 'note', label: 'Reason (optional)', style: 2, required: false, max_length: 300 })],
  }),
  denyform: async (i, ctx, actor, requestId) => {
    await schedule.respondRequest(ctx.db, { requestId: Number(requestId), action: 'deny', actor, note: i.fields.getTextInputValue('note') });
    await quiet(i, 'Denied. Use **Suggest another time** on a request, or `/schedule request`, to offer a time that works.');
  },
  // Suggest another time: a menu of the times that suit both rosters, or a form to type one.
  counter: async (i, ctx, actor, requestId) => {
    const r = await schedule.getRequest(ctx.db, Number(requestId));
    if (!r || r.status !== 'pending') throw new UserError('That request is no longer open.');
    const tz = tzOf(ctx);
    const rec = await schedule.recommendedTimes(ctx.db, r.series_id, { tz, limit: 10 });
    const options = rec.times.filter(t => new Date(t.at).getTime() !== new Date(r.proposed_at).getTime()).map(t => ({
      label: formatWhen(t.at, tz).slice(0, 100), value: t.at,
      description: `${rec.series.home_team} ${t.home}/${t.home_roster} · ${rec.series.away_team} ${t.away}/${t.away_roster} free${t.full ? ' · full five each' : ''}`.slice(0, 100),
    }));
    await quiet(i, options.length ? 'Pick a time that suits both rosters, or type your own:' : 'Nobody has filled in availability, so there is nothing to suggest. Type a time:', {
      components: [
        ...(options.length ? [row({ type: 3, custom_id: `${PREFIX}pick:${requestId}`, placeholder: 'Suggested times', options })] : []),
        row(button(`type:${requestId}`, 'Type a time', 2)),
      ],
    });
  },
  pick: async (i, ctx, actor, requestId) => {
    const r = await schedule.counterRequest(ctx.db, { requestId: Number(requestId), at: i.values[0], actor, source: 'discord' });
    await i.update({ content: `Suggested ${stamp(r.proposed_at)} to **${escapeMd(r.to_team)}**.`, components: [] });
  },
  type: (i, ctx, actor, requestId) => i.showModal({
    custom_id: `${PREFIX}typeform:${requestId}`, title: 'Suggest another time',
    components: [
      row({ type: 4, custom_id: 'when', label: `When (${tzOf(ctx)} time)`.slice(0, 45), style: 1, required: true, placeholder: 'sat 8pm   ·   12/6 9:30pm   ·   tomorrow 9pm', max_length: 40 }),
      row({ type: 4, custom_id: 'message', label: 'Note for the other team (optional)', style: 2, required: false, max_length: 300 }),
    ],
  }),
  typeform: async (i, ctx, actor, requestId) => {
    const when = parseWhen(i.fields.getTextInputValue('when'), tzOf(ctx));
    if (!when) throw new UserError('I could not read that time. Try something like `sat 8pm` or `12/6 9:30pm`.');
    const r = await schedule.counterRequest(ctx.db, { requestId: Number(requestId), at: when, message: i.fields.getTextInputValue('message'), actor, source: 'discord' });
    await quiet(i, `Suggested ${stamp(r.proposed_at)} to **${escapeMd(r.to_team)}**.`);
  },
};

export async function handle(interaction, ctx) {
  if (interaction.isAutocomplete?.()) {
    const focused = interaction.options.getFocused(true);
    const choices = await (focused.name === 'time' ? timeChoices(interaction, ctx, focused.value)
      : focused.name === 'team' ? teamChoices(interaction, ctx, focused.value) : matchupChoices(interaction, ctx, focused.value))
      .catch(err => { console.error(err); return []; });
    return interaction.respond(choices);
  }
  try {
    const [key, arg] = interaction.isChatInputCommand?.()
      ? [`${interaction.commandName} ${interaction.options.getSubcommand()}`]
      : interaction.customId.slice(PREFIX.length).split(':');
    await ACTIONS[key](interaction, ctx, await actorOf(interaction, ctx), arg);
  } catch (err) {
    await replyError(interaction, err);
  }
  await sync(interaction.client, ctx);
}

// ---------- keeping Discord in line with the database ----------

const HINT = 'Scheduling: the bot cannot see or post in a scheduling or game day channel (/schedule setup, or SCHEDULE_CHANNEL_ID and GAME_DAY_CHANNEL_ID). '
  + 'Give it View Channel, Send Messages and Embed Links there.';

// Runs are chained, so a button press and the timer never post the same thing twice.
export function sync(client, ctx) {
  ctx.scheduleSync = (ctx.scheduleSync ?? Promise.resolve()).then(() => tick(client, ctx)).then(() => clearLog('Scheduling'), err => logOnce('Scheduling', err, HINT));
  return ctx.scheduleSync;
}

async function staffMentions(ctx, teamId) {
  const pings = await schedule.staffIds(ctx.db, teamId);
  const team = await ctx.db.get('SELECT discord_role_id FROM teams WHERE id = ?', teamId);
  return { pings, roleId: team?.discord_role_id || '' };
}

// Posts new requests and brings the cards of answered ones up to date.
export async function announceRequests(client, ctx) {
  const { db } = ctx;
  for (const r of await schedule.requestsToAnnounce(db)) {
    try {
      if (r.status === 'pending' && !r.discord_message_id) {
        const { requests: channelId } = await channels(ctx, r.league_id);
        if (!channelId) continue; // no channel yet: it waits (the site still shows it)
        const channel = await client.channels.fetch(channelId);
        const message = await channel.send(requestPayload(r, { ...(await staffMentions(ctx, r.to_team_id)), counts: await countsFor(ctx, r), siteUrl: ctx.siteUrl }));
        await schedule.markRequestAnnounced(db, r.id, r.status, { channelId, messageId: message.id });
        continue;
      }
      await schedule.markRequestAnnounced(db, r.id, r.status); // first: a card that cannot be edited is not retried forever
      if (!r.discord_message_id) continue; // answered before it was ever posted
      const channel = await client.channels.fetch(r.discord_channel_id);
      await channel.messages.edit(r.discord_message_id, requestPayload(r, { siteUrl: ctx.siteUrl }));
      // Editing a message notifies nobody, so the team that asked gets a short line of its own.
      if (r.status === 'accepted' || r.status === 'denied') {
        // Like the request card: a team with no owner or captain set is pinged by its role.
        const { pings, roleId } = await staffMentions(ctx, r.from_team_id);
        const who = pings.length ? pings.map(id => `<@${id}>`).join(' ') : roleId ? `<@&${roleId}>` : '';
        await channel.send({
          content: r.status === 'accepted'
            ? `✅ ${who} **${escapeMd(r.from_team)} vs ${escapeMd(r.to_team)}** is set: ${stamp(r.proposed_at)} (<t:${unix(r.proposed_at)}:R>).`
            : `❌ ${who} **${escapeMd(r.to_team)}** cannot play ${stamp(r.proposed_at)}.${r.response_note ? ` "${escapeMd(r.response_note)}"` : ''} Ask for another time with \`/schedule request\`.`,
          allowedMentions: { users: pings, roles: !pings.length && roleId ? [roleId] : [] },
          reply: { messageReference: r.discord_message_id, failIfNotExists: false },
        });
      }
      clearLog(`Schedule request ${r.id}`);
    } catch (err) {
      logOnce(`Schedule request ${r.id}`, err, `Schedule request ${r.id}: could not update Discord. ${HINT}`);
    }
  }
}

// Game day previews. force (the /schedule preview command): every matchup in the next 30 hours,
// whatever the hour and whether or not it was posted before. Each league's previews go to its
// own game day channel. Returns how many were posted, or null when no league has a channel.
export async function postPreviews(client, ctx, { force = false, now = new Date() } = {}) {
  const { db } = ctx;
  const general = (await channels(ctx)).gameday;
  if (!general && !(await Promise.all(LEAGUE_CHOICES.map(l => channels(ctx, l.value)))).some(c => c.gameday)) return null;
  const due = force
    ? await db.all(`SELECT id, scheduled_at FROM series WHERE scheduled_at > ?::timestamptz AND scheduled_at < ?::timestamptz
        AND home_team_id IS NOT NULL AND away_team_id IS NOT NULL ORDER BY scheduled_at, id`,
    new Date(now.getTime() - 3600e3).toISOString(), new Date(now.getTime() + 30 * 3600e3).toISOString())
    : await gameday.previewsDue(db, { tz: tzOf(ctx), hour: ctx.gameDayHour ?? 10, now });
  if (!due.length) return 0;
  const byChannel = new Map();
  for (const s of due) {
    const { league_id: leagueId } = await db.get('SELECT league_id FROM series WHERE id = ?', s.id);
    const channelId = (await channels(ctx, leagueId)).gameday;
    if (!channelId) continue; // this league has no channel yet: it waits
    await gameday.markPreviewPosted(db, s.id, s.scheduled_at); // first: a preview that cannot be posted is not retried forever
    if (!byChannel.has(channelId)) byChannel.set(channelId, []);
    byChannel.get(channelId).push(gameday.previewEmbed(await gameday.gamePreview(db, ctx.ingest, s.id, ctx.fetchImpl ?? fetch), { siteUrl: ctx.siteUrl }));
  }
  let posted = 0;
  for (const [channelId, embeds] of byChannel) {
    const channel = await client.channels.fetch(channelId);
    for (let k = 0; k < embeds.length; k += 10) {
      await channel.send({
        content: k ? '' : `🏀 **Game day.** ${embeds.length === 1 ? 'One matchup' : `${embeds.length} matchups`} on the schedule.`,
        embeds: embeds.slice(k, k + 10), allowedMentions: { parse: [] },
      });
    }
    posted += embeds.length;
  }
  return posted;
}

// A ping for both teams shortly before tip-off.
export async function postReminders(client, ctx, now = new Date()) {
  for (const s of await gameday.remindersDue(ctx.db, { minutes: REMIND_MINUTES, now })) {
    const { gameday: channelId } = await channels(ctx, s.league_id);
    if (!channelId) continue;
    await gameday.markReminded(ctx.db, s.id, s.scheduled_at);
    const roles = [s.home_role, s.away_role].filter(Boolean);
    const channel = await client.channels.fetch(channelId);
    await channel.send({
      content: `⏰ **${escapeMd(s.home_team)} vs ${escapeMd(s.away_team)}** tips off <t:${unix(s.scheduled_at)}:R>. ${roles.map(id => `<@&${id}>`).join(' ')}`.trim(),
      allowedMentions: { roles },
    });
  }
}

// The messages of one availability nudge: a line per team, players pinged (or named, when their
// record has no Discord account). Split so each stays under Discord's length limit.
export function nudgeMessages(list, { siteUrl = '' } = {}) {
  const where = siteUrl ? `${siteUrl.replace(/\/$/, '')}/#scheduling` : 'the Scheduling page of the league website';
  const head = `📅 **${list.round} is coming up.** These players have not filled in when they can play, so their team's best times cannot count them:`;
  const foot = `It takes a minute: ${where}`;
  const messages = [];
  let lines = [head], users = [];
  const flush = last => {
    if (last) lines.push(foot);
    messages.push({ content: lines.join('\n'), allowedMentions: { users } });
    lines = []; users = [];
  };
  for (const t of list.teams) {
    const line = `**${escapeMd(t.team)}**: ${t.players.map(p => (p.discord_id ? `<@${p.discord_id}>` : escapeMd(p.tag))).join(', ')}`.slice(0, 1800);
    if (lines.join('\n').length + line.length > 1700 || users.length > 80) flush(false);
    lines.push(line);
    users.push(...t.players.filter(p => p.discord_id).map(p => p.discord_id));
  }
  flush(true);
  return messages;
}

// Reminds players with no availability, once per weekend, a couple of days before it
// (NUDGE_DAYS_BEFORE, NUDGE_HOUR). force (the /schedule nudge command): now, even if already sent.
// Each league's teams are reminded in that league's requests channel.
// Returns how many players were reminded, or null when there is no channel.
export async function postNudge(client, ctx, { force = false, now = new Date() } = {}) {
  const where = new Map();
  for (const id of [null, ...LEAGUE_CHOICES.map(l => l.value)]) where.set(id, (await channels(ctx, id)).requests);
  if (![...where.values()].some(Boolean)) return null;
  const list = await schedule.nudgeList(ctx.db, { tz: tzOf(ctx), now, daysBefore: ctx.nudgeDaysBefore ?? 2, hour: ctx.nudgeHour ?? 18 });
  if (!list) return 0;
  if (!force) {
    if (now < new Date(list.send_at)) return 0;
    const sent = await ctx.db.get('SELECT value FROM settings WHERE key = ?', NUDGE_KEY);
    if (sent && JSON.parse(sent.value) === list.week_start) return 0;
  }
  await ctx.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', NUDGE_KEY, JSON.stringify(list.week_start));
  const byChannel = new Map();
  for (const t of list.teams) {
    const channelId = where.get(t.league_id) ?? where.get(null);
    if (!channelId) continue;
    if (!byChannel.has(channelId)) byChannel.set(channelId, []);
    byChannel.get(channelId).push(t);
  }
  let reminded = 0;
  for (const [channelId, teams] of byChannel) {
    const channel = await client.channels.fetch(channelId);
    for (const message of nudgeMessages({ ...list, teams }, { siteUrl: ctx.siteUrl })) await channel.send(message);
    reminded += teams.reduce((n, t) => n + t.players.length, 0);
  }
  return reminded;
}

async function tick(client, ctx) {
  await schedule.expireRequests(ctx.db);
  await announceRequests(client, ctx);
  await postPreviews(client, ctx);
  await postReminders(client, ctx);
  // The weekly nudge goes out by itself only with SCHEDULE_NUDGES=1; /schedule nudge always works.
  // It is due once a week, so the timer looks every 10 minutes, not every tick.
  if (ctx.autoNudge && Date.now() - (ctx.nudgeCheckedAt ?? 0) >= NUDGE_CHECK_MS) {
    ctx.nudgeCheckedAt = Date.now();
    await postNudge(client, ctx);
  }
}

export function start(client, ctx) {
  Promise.all([null, ...LEAGUE_CHOICES.map(l => l.value)].map(id => channels(ctx, id))).then(all => {
    if (!all.some(c => c.requests)) console.warn('No scheduling channel is set: requests work on the site, but nothing is posted in Discord. Run /schedule setup, or set SCHEDULE_CHANNEL_ID.');
  }).catch(() => {});
  sync(client, ctx);
  setInterval(() => sync(client, ctx), TICK_MS);
}

export default { commands, names: ['schedule'], prefix: PREFIX, handle, start };
