// Player sign-ups in Discord (the form: src/signup.js). When someone fills in the sign-up form on
// the site, the bot posts who they are in the sign-up channel: their Discord account, the
// positions they prefer and who referred them. The rest (blurb, hours, screenshots) stays in the
// Commissioner's Desk.
//
//   /signup setup   commissioners: choose the channel for new sign-ups
import { UserError } from '../src/league.js';
import { signupsToAnnounce, markSignupAnnounced, saveSignupDiscord, LEAGUES } from '../src/signup.js';
import { savedRoles } from '../src/roster.js';
import { escapeMd } from '../src/gamenews.js';

const TICK_MS = 15_000;
const EPHEMERAL = 64;
const MANAGE_GUILD = 32n;
const CHANNEL_KEY = 'signup_channel';

export const commands = [{
  contexts: [0], integration_types: [0], type: 1, name: 'signup', description: 'Player sign-ups',
  options: [{
    type: 1, name: 'setup', description: 'Commissioners: choose the channel where new player sign-ups are posted',
    options: [{ type: 7, name: 'channel', description: 'Channel for sign-ups', channel_types: [0, 5], required: true }],
  }],
}];

// The sign-up channel: from the settings file, or what /signup setup saved.
export async function channelId(ctx) {
  if (ctx.signupChannelId) return ctx.signupChannelId;
  const row = await ctx.db.get('SELECT value FROM settings WHERE key = ?', CHANNEL_KEY);
  return row ? JSON.parse(row.value) : '';
}

// The Discord account behind the tag someone typed, when the server has exactly that username.
async function memberId(client, ctx, tag) {
  try {
    const guild = ctx.guildId ? await client.guilds.fetch(ctx.guildId) : null;
    const name = tag.replace(/^@/, '').toLowerCase();
    const found = guild ? await guild.members.search({ query: name, limit: 10 }) : [];
    return [...found.values()].find(m => m.user?.username?.toLowerCase() === name)?.id ?? null;
  } catch {
    return null;
  }
}

// s: a sign-up from src/signup.js signupsToAnnounce. id: their Discord account, when it was found.
export function signupPayload(s, { id = null, siteUrl = '' } = {}) {
  const url = (siteUrl || '').replace(/\/$/, '');
  const lines = [
    `**Discord:** ${id ? `<@${id}> (${escapeMd(s.discordTag)})` : escapeMd(s.discordTag)}`,
    `**Positions:** ${escapeMd(s.positions)}`,
    `**Referred by:** ${s.referral ? escapeMd(s.referral) : 'not given'}`,
  ];
  if (url) lines.push('', `[Open the Commissioner's Desk](${url}/#desk)`);
  return {
    embeds: [{ title: `📝 New player sign-up · ${LEAGUES[s.league] ?? s.league}`, description: lines.join('\n'), color: 0x00cfff }],
    allowedMentions: { parse: [] },   // shows the name without pinging them
  };
}

// Posts every sign-up not posted yet. Each is marked before it is sent, so one that cannot be
// posted is not tried again forever.
export async function tick(client, ctx) {
  const waiting = await signupsToAnnounce(ctx.db);
  // Their Discord account is looked up once and kept with the sign-up, with or without a
  // channel: approving the sign-up links the player record to it.
  for (const s of waiting.filter(x => x.discordId === undefined)) {
    s.discordId = (await memberId(client, ctx, s.discordTag)) ?? '';
    await saveSignupDiscord(ctx.db, s.id, s.discordId);
  }
  const id = await channelId(ctx);
  if (!id || !waiting.length) return; // nothing is marked, so they are all posted once a channel is set
  const channel = await client.channels.fetch(id);
  for (const s of waiting) {
    await markSignupAnnounced(ctx.db, s.id);
    await channel.send(signupPayload(s, { id: s.discordId || null, siteUrl: ctx.siteUrl }));
  }
}

let busy = false;
async function sync(client, ctx) {
  if (busy) return;
  busy = true;
  try {
    await tick(client, ctx);
  } catch (err) {
    console.error(`Sign-ups: ${err.message}`);
  } finally {
    busy = false;
  }
}

export async function handle(i, ctx) {
  try {
    const saved = await savedRoles(ctx.db);
    const roleId = ctx.commissionerRoleId || saved.commissioner || '';
    const commissioner = Boolean(i.memberPermissions?.has(MANAGE_GUILD)) || Boolean(roleId && i.member?.roles?.cache?.has(roleId));
    if (!commissioner) throw new UserError('Only commissioners can do that.', 403);
    const channel = i.options.getChannel('channel');
    await ctx.db.run(`INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`, CHANNEL_KEY, JSON.stringify(channel.id));
    await i.reply({ content: `New player sign-ups will be posted in <#${channel.id}>.${ctx.signupChannelId ? ' (SIGNUP_CHANNEL_ID in the settings file still wins over this.)' : ''}`, flags: EPHEMERAL, allowedMentions: { parse: [] } });
  } catch (err) {
    if (!(err instanceof UserError)) console.error(err);
    await i.reply({ content: err instanceof UserError ? err.message : 'Something went wrong. Try again.', flags: EPHEMERAL });
  }
  await sync(i.client, ctx);
}

export function start(client, ctx) {
  channelId(ctx).then(id => {
    if (!id) console.warn('No sign-up channel is set: sign-ups reach the Commissioner\'s Desk, but nothing is posted in Discord. Run /signup setup, or set SIGNUP_CHANNEL_ID.');
  }).catch(() => {});
  sync(client, ctx);
  setInterval(() => sync(client, ctx), TICK_MS);
}

export default { commands, names: ['signup'], handle, start };
