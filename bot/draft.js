// The draft in Discord (rules: src/draft.js). Owners pick on the site's Draft page; the bot tells
// the server what is happening in the draft channel:
//
//   - the draft is announced (with its start time), and again an hour before it starts
//   - the draft is live
//   - every pick, as a card
//   - who is on the clock, with that team's owners pinged
//   - a recap of every team's picks when it ends
//
//   /draft setup    commissioners: choose the draft channel
//   /draft status   where the draft stands
//
// The bot's tick also moves the draft along (src/draft.js advance): it starts it at its start
// time and makes the pick for a team whose clock ran out, even when nobody has the page open.
import { UserError } from '../src/league.js';
import * as draft from '../src/draft.js';
import { escapeMd } from '../src/gamenews.js';
import { positionsFromRoles } from '../src/solo.js';
import { EPHEMERAL, isCommissioner, replyError, logOnce, clearLog, cachedSetting, saveSetting } from './util.js';

const TICK_MS = 5_000;       // while a draft is open, live or paused
const IDLE_TICK_MS = 60_000; // no draft, one still being set up, or one that is over
const BUSY = ['open', 'live', 'paused'];
const POSITIONS_MS = 120_000;
const SOON_MS = 3600e3;
const CHANNEL_KEY = 'draft_channel';

const sub = (name, description, options = []) => ({ type: 1, name, description, options });
export const commands = [{
  contexts: [0], integration_types: [0], type: 1, name: 'draft', description: 'The pre-season draft',
  options: [
    sub('status', 'Where the draft stands: when it starts, or who is on the clock'),
    sub('setup', 'Commissioners: choose the channel for draft announcements and picks', [
      { type: 7, name: 'channel', description: 'Channel for the draft', channel_types: [0, 5], required: true },
    ]),
  ],
}];

const unix = d => Math.floor(new Date(d).getTime() / 1000);
const site = ctx => (ctx.siteUrl || '').replace(/\/$/, '');
const link = ctx => (site(ctx) ? `${site(ctx)}/#draft` : '');
const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
const quiet = (i, content) => i.reply({ content, flags: EPHEMERAL, allowedMentions: { parse: [] } });
const teamName = async (db, id) => (await db.get('SELECT name FROM teams WHERE id = ?', id))?.name ?? 'A team';

// The draft channel: from .env, or what /draft setup saved.
export async function channelId(ctx) {
  if (ctx.draftChannelId) return ctx.draftChannelId;
  return (await cachedSetting(ctx.db, CHANNEL_KEY)) ?? '';
}

// ---------- what gets posted ----------

export function openPayload(d, { url = '' } = {}) {
  const lines = [d.starts_at ? `Starts <t:${unix(d.starts_at)}:F> (<t:${unix(d.starts_at)}:R>).` : 'The date will be announced soon.',
    '', '**Players with no team:** you are in the draft pool already. Take your name out on the Draft page if you do not want to be picked.',
    '**G-League owners:** choose your five protected players. Everyone else on your roster can be drafted, unless they opt out.',
    '**Premier owners and captains:** build your wish list. If your clock runs out, your top name still available is picked for you.'];
  if (d.declare_by) lines.push('', `Opting out and protecting close <t:${unix(d.declare_by)}:F>.`);
  return {
    embeds: [{ title: `📣 ${d.name}`.slice(0, 256), description: lines.join('\n'), color: 0x00cfff, ...(url ? { url } : {}) }],
    allowedMentions: { parse: [] },
  };
}

export const soonPayload = (d, { url = '' } = {}) => ({
  content: `⏳ **${escapeMd(d.name)}** starts <t:${unix(d.starts_at)}:R>.${url ? ` Watch it live: ${url}` : ''}`,
  allowedMentions: { parse: [] },
});

export const livePayload = (d, { url = '' } = {}) => ({
  embeds: [{ title: `🔴 ${d.name} is live`.slice(0, 256), description: `${d.pick_seconds >= 60 ? `${Math.round(d.pick_seconds / 60 * 10) / 10} minutes` : `${d.pick_seconds} seconds`} per pick.${url ? `\n\n**[Watch the draft board](${url})**` : ''}`, color: 0xff5c78 }],
  allowedMentions: { parse: [] },
});

// k: a draft_picks row from src/draft.js picksToAnnounce. stats: that player's season line.
export function pickPayload(k, { stats = null, siteUrl = '' } = {}) {
  if (k.passed) return { content: `**${escapeMd(k.team)}** pass on pick ${k.overall} (round ${k.round}).`, allowedMentions: { parse: [] } };
  const who = `${escapeMd(k.tag ?? 'a player')}${k.discord_id ? ` (<@${k.discord_id}>)` : ''}`;
  const lines = [`With the **${ordinal(k.overall)} pick**, **${escapeMd(k.team)}** select`, `# ${who}`];
  if (stats?.gp) lines.push(`${stats.ppg} PTS · ${stats.rpg} REB · ${stats.apg} AST in ${stats.gp} game${stats.gp === 1 ? '' : 's'}`);
  else if (stats?.past) lines.push(`Past seasons: ${stats.past.ppg} PTS · ${stats.past.rpg} REB · ${stats.past.apg} AST in ${stats.past.gp} games`);
  const notes = [k.from_team ? `From ${k.from_team} (G-League)` : 'Free agent',
    k.auto === 'queue' ? 'Clock ran out: taken from their wish list' : k.auto === 'best' ? 'Clock ran out: best player available' : k.by_name ? `Picked by ${k.by_name}` : ''].filter(Boolean);
  const base = siteUrl.replace(/\/$/, '');
  return {
    embeds: [{
      title: `Round ${k.round} · Pick ${k.pick_in_round} · #${k.overall} overall`,
      description: lines.join('\n').slice(0, 4000), color: 0x7dffb2, footer: { text: notes.join(' · ').slice(0, 2000) },
      ...(base && k.player_id && k.photo_version > 0 ? { thumbnail: { url: `${base}/api/players/${k.player_id}/photo?v=${k.photo_version}` } } : {}),
    }],
    allowedMentions: { parse: [] },
  };
}

// turn: { overall, round, pick }. pings: Discord ids of the team's owners; roleId: the team's role,
// pinged when it has no owner set.
export function clockPayload(turn, { team, endsAt, pings = [], roleId = '', url = '' } = {}) {
  const who = pings.length ? pings.map(id => `<@${id}>`).join(' ') : roleId ? `<@&${roleId}>` : '';
  return {
    content: `⏱️ ${who} **${escapeMd(team)}** are on the clock: pick #${turn.overall} (round ${turn.round}, pick ${turn.pick}). The clock runs out <t:${unix(endsAt)}:R>.${url ? ` ${url}` : ''}`.replace(/ {2,}/g, ' '),
    allowedMentions: { users: pings, roles: !pings.length && roleId ? [roleId] : [] },
  };
}

// classes: rows of { team, overall, round, tag } from src/draft.js draftClasses.
export function recapPayload(d, classes, { url = '' } = {}) {
  const byTeam = new Map();
  for (const c of classes) byTeam.set(c.team, [...(byTeam.get(c.team) ?? []), c]);
  const fields = [...byTeam].slice(0, 25).map(([team, list]) => ({
    name: team.slice(0, 256), value: list.map(c => `#${c.overall} ${escapeMd(c.tag)}`).join('\n').slice(0, 1024), inline: true,
  }));
  return {
    embeds: [{
      title: `🏁 ${d.name}: that's a wrap`.slice(0, 256),
      description: `${classes.length} player${classes.length === 1 ? '' : 's'} drafted.${url ? ` [See the full board](${url})` : ''}`, color: 0x00cfff, fields,
    }],
    allowedMentions: { parse: [] },
  };
}

// ---------- keeping Discord in line with the draft ----------

const mark = (db, id, column) => db.run(`UPDATE drafts SET ${column} = true WHERE id = ?`, id);

// Moves the draft along, then posts whatever has not been posted yet. Each thing is marked as
// said before it is sent, so one that cannot be posted is not tried again forever.
export async function tick(client, ctx, now = new Date()) {
  await draft.advance(ctx.db, now);
  let d = await draft.currentDraft(ctx.db);
  ctx.draftBusy = Boolean(d && BUSY.includes(d.status)); // start() ticks fast only while this is true
  if (!d || d.status === 'setup') return;
  const id = await channelId(ctx);
  if (!id) return; // nothing is marked, so it is all announced once a channel is set
  const channel = await client.channels.fetch(id);
  const url = link(ctx);

  if (!d.announced_open) {
    await mark(ctx.db, d.id, 'announced_open');
    if (d.status === 'open') await channel.send(openPayload(d, { url }));
  }
  if (d.status === 'open' && d.starts_at && !d.announced_soon) {
    const left = new Date(d.starts_at).getTime() - now.getTime();
    if (left > 0 && left <= SOON_MS) {
      await mark(ctx.db, d.id, 'announced_soon');
      await channel.send(soonPayload(d, { url }));
    }
  }
  if (d.status !== 'open' && !d.announced_live) {
    await mark(ctx.db, d.id, 'announced_live');
    await channel.send(livePayload(d, { url }));
  }
  if (d.pending_notice) {
    await ctx.db.run('UPDATE drafts SET pending_notice = NULL WHERE id = ?', d.id);
    await channel.send({ content: `↩️ ${d.pending_notice}`, allowedMentions: { parse: [] } });
  }
  for (const k of await draft.picksToAnnounce(ctx.db, d.id)) {
    await draft.markPickAnnounced(ctx.db, d.id, k.overall);
    await channel.send(pickPayload(k, { stats: k.player_id ? await draft.statsFor(ctx.db, k.player_id) : null, siteUrl: ctx.siteUrl }));
  }
  d = await draft.currentDraft(ctx.db);
  ctx.draftBusy = BUSY.includes(d.status);
  if (d.status === 'live' && d.current_pick && d.clock_pinged_pick !== d.current_pick) {
    await ctx.db.run('UPDATE drafts SET clock_pinged_pick = ? WHERE id = ?', d.current_pick, d.id);
    const turn = draft.turnOf(d, d.current_pick);
    const team = await ctx.db.get('SELECT name, discord_role_id FROM teams WHERE id = ?', turn.team_id);
    await channel.send(clockPayload(turn, { team: team.name, endsAt: d.clock_ends_at, pings: await draft.ownerIds(ctx.db, turn.team_id), roleId: team.discord_role_id || '', url }));
  }
  if (d.status === 'complete' && !d.announced_complete) {
    await mark(ctx.db, d.id, 'announced_complete');
    await channel.send(recapPayload(d, await draft.draftClasses(ctx.db), { url }));
  }
}

// Reads every member's position roles (PG, SG, SF, PF, C) and saves them on their player record,
// so the Draft page can show what each prospect plays. Only while a draft is set up and not over.
export async function syncPositions(client, ctx) {
  const d = await draft.currentDraft(ctx.db);
  if (!d || d.status === 'complete') return 0;
  const guild = client.guilds.cache.get(ctx.guildId) ?? client.guilds.cache.first();
  if (!guild) return 0;
  const found = new Map();
  for (let after; ;) { // the member list comes 1000 at a time
    const page = [...(await guild.members.list({ limit: 1000, after })).values()];
    for (const m of page) found.set(m.user.id, positionsFromRoles([...m.roles.cache.values()].map(r => r.name)));
    if (page.length < 1000) break;
    after = page.at(-1).user.id;
  }
  return draft.savePositions(ctx.db, found);
}

const HINT = 'Draft: the bot cannot see or post in the draft channel (/draft setup, or DRAFT_CHANNEL_ID). Give it View Channel, Send Messages and Embed Links there.';

// Runs are chained, so the timer never posts the same thing twice.
export function sync(client, ctx) {
  ctx.draftSync = (ctx.draftSync ?? Promise.resolve()).then(() => tick(client, ctx)).then(() => clearLog('Draft'), err => logOnce('Draft', err, HINT));
  return ctx.draftSync;
}

// ---------- commands ----------

const ACTIONS = {
  'draft setup': async (i, ctx) => {
    if (!(await isCommissioner(i, ctx))) throw new UserError('Only commissioners can do that.', 403);
    const channel = i.options.getChannel('channel');
    await saveSetting(ctx.db, CHANNEL_KEY, channel.id);
    await quiet(i, `Draft announcements and picks will be posted in <#${channel.id}>.${ctx.draftChannelId ? ' (DRAFT_CHANNEL_ID in the settings file still wins over this.)' : ''}`);
  },
  'draft status': async (i, ctx) => {
    const d = await draft.currentDraft(ctx.db);
    const url = link(ctx);
    if (!d || d.status === 'setup') return quiet(i, 'No draft has been announced yet.');
    if (d.status === 'open') return quiet(i, `**${escapeMd(d.name)}** ${d.starts_at ? `starts <t:${unix(d.starts_at)}:F> (<t:${unix(d.starts_at)}:R>)` : 'has no start time yet'}.${url ? ` ${url}` : ''}`);
    if (d.status === 'complete') return quiet(i, `**${escapeMd(d.name)}** is over.${url ? ` The full board: ${url}` : ''}`);
    const turn = draft.turnOf(d, d.current_pick);
    return quiet(i, `**${escapeMd(await teamName(ctx.db, turn.team_id))}** are on the clock: pick #${turn.overall} (round ${turn.round}, pick ${turn.pick}).${d.status === 'paused' ? ' The draft is paused.' : ` The clock runs out <t:${unix(d.clock_ends_at)}:R>.`}${url ? ` ${url}` : ''}`);
  },
};

export async function handle(interaction, ctx) {
  try {
    await ACTIONS[`${interaction.commandName} ${interaction.options.getSubcommand()}`](interaction, ctx);
  } catch (err) {
    await replyError(interaction, err);
  }
  await sync(interaction.client, ctx);
}

export function start(client, ctx) {
  channelId(ctx).then(id => {
    if (!id) console.warn('No draft channel is set: the draft works on the site, but nothing is posted in Discord. Run /draft setup, or set DRAFT_CHANNEL_ID.');
  }).catch(() => {});
  // Every 5 seconds while a draft is open, live or paused (the pick clock); once a minute otherwise.
  const loop = () => sync(client, ctx).then(() => setTimeout(loop, ctx.draftBusy ? TICK_MS : IDLE_TICK_MS));
  loop();
  let warned = false;
  const positions = () => syncPositions(client, ctx).catch(err => {
    if (!warned) console.warn(`Could not read position roles for the draft (${err.message}). The bot needs Server Members Intent: Discord Developer Portal → your app → Bot → Privileged Gateway Intents.`);
    warned = true;
  });
  positions();
  setInterval(positions, POSITIONS_MS);
}

export default { commands, names: ['draft'], handle, start };
