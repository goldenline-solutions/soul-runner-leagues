// Player sign-ups in Discord (the form: src/signup.js). When someone fills in the sign-up form on
// the site, the bot posts who they are in the sign-up channel: their Discord account, the
// positions they prefer and who referred them. The rest (blurb, hours, screenshots) stays in the
// Commissioner's Desk.
//
//   /signup setup   commissioners: choose the channel for new sign-ups
import { UserError } from '../src/league.js';
import { signupsToAnnounce, markSignupAnnounced, saveSignupDiscord, LEAGUES } from '../src/signup.js';
import { escapeMd } from '../src/gamenews.js';
import { EPHEMERAL, SITE_COLOR, siteBase, isCommissioner, replyError, logOnce, clearLog, cachedSetting, saveSetting } from './util.js';

const TICK_MS = 15_000;
const CHANNEL_KEY = 'signup_channel';
const CLAIMS_KEY = 'claims_posted_through'; // the highest profile claim id already posted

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
  return (await cachedSetting(ctx.db, CHANNEL_KEY)) ?? '';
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

// c: a pending profile_claims row with the claimed record's name as `tag`.
export function claimPayload(c, { siteUrl = '' } = {}) {
  const url = siteBase({ siteUrl });
  const lines = [
    `**Discord:** <@${c.discord_id}> (${escapeMd(c.discord_name)})`,
    `**Claims the player record:** ${escapeMd(c.tag)}`,
  ];
  if (url) lines.push('', `[Approve or reject it in the Commissioner's Desk](${url}/#desk)`);
  return {
    embeds: [{ title: '🙋 Profile claim', description: lines.join('\n'), color: SITE_COLOR }],
    allowedMentions: { parse: [] },   // shows the name without pinging them
  };
}

// Profile claims made on the site that have not been posted yet. The first run only notes the
// newest claim, so claims from before this existed are not all posted at once.
export async function claimsToPost(db) {
  const row = await db.get('SELECT value FROM settings WHERE key = ?', CLAIMS_KEY);
  if (!row) {
    const { max } = await db.get('SELECT COALESCE(MAX(id), 0)::int AS max FROM profile_claims');
    await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', CLAIMS_KEY, JSON.stringify(max));
    return [];
  }
  return db.all(`SELECT c.id, c.discord_id, c.discord_name, p.discord_tag AS tag FROM profile_claims c JOIN players p ON p.id = c.player_id
    WHERE c.status = 'pending' AND c.id > ? ORDER BY c.id`, Number(JSON.parse(row.value)) || 0);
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
  const claims = await claimsToPost(ctx.db);
  const id = await channelId(ctx);
  if (!id || !(waiting.length + claims.length)) return; // nothing is marked, so they are all posted once a channel is set
  const channel = await client.channels.fetch(id);
  for (const s of waiting) {
    await markSignupAnnounced(ctx.db, s.id);
    await channel.send(signupPayload(s, { id: s.discordId || null, siteUrl: ctx.siteUrl }));
  }
  // Profile claims wait in the Commissioner's Desk too; this is the heads-up. Marked before sending.
  for (const c of claims) {
    await ctx.db.run('UPDATE settings SET value = ? WHERE key = ?', JSON.stringify(c.id), CLAIMS_KEY);
    await channel.send(claimPayload(c, { siteUrl: ctx.siteUrl }));
  }
}

let busy = false;
async function sync(client, ctx) {
  if (busy) return;
  busy = true;
  try {
    await tick(client, ctx);
    clearLog('Sign-ups');
  } catch (err) {
    logOnce('Sign-ups', err, 'Sign-ups: the bot cannot see or post in the sign-up channel (/signup setup, or SIGNUP_CHANNEL_ID). Give it View Channel, Send Messages and Embed Links there.');
  } finally {
    busy = false;
  }
}

export async function handle(i, ctx) {
  try {
    if (!(await isCommissioner(i, ctx))) throw new UserError('Only commissioners can do that.', 403);
    const channel = i.options.getChannel('channel');
    await saveSetting(ctx.db, CHANNEL_KEY, channel.id);
    await i.reply({ content: `New player sign-ups will be posted in <#${channel.id}>.${ctx.signupChannelId ? ' (SIGNUP_CHANNEL_ID in the settings file still wins over this.)' : ''}`, flags: EPHEMERAL, allowedMentions: { parse: [] } });
  } catch (err) {
    await replyError(i, err);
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
