// Shared by the bot's features: who counts as a commissioner, one error reply, logging a problem
// once instead of on every tick, cached channel settings, and the startup check.
import { UserError } from '../src/league.js';
import { savedRoles } from '../src/roster.js';

export const EPHEMERAL = 64;
export const MANAGE_GUILD = 32n;
export const SITE_COLOR = 0x00cfff; // the site's cyan
// Discord permission bits (PermissionFlagsBits), kept here so features need no discord.js import.
const VIEW_CHANNEL = 1n << 10n, SEND_MESSAGES = 1n << 11n, EMBED_LINKS = 1n << 14n, MENTION_EVERYONE = 1n << 17n;
// Discord's error codes for "the bot cannot see this" and "the bot may not do this".
const PERMISSION_CODES = [50001, 50013];

export const siteBase = ctx => (ctx.siteUrl || '').replace(/\/$/, '');

// ---------- who is a commissioner ----------

// The commissioner role: from the settings file, or what /roster autoroles found and saved.
export async function commissionerRoleId(ctx) {
  return ctx.commissionerRoleId || (await savedRoles(ctx.db)).commissioner || '';
}

// Manage Server, or the commissioner role. With moderators: true the MODERATOR_ROLE_ID role
// passes too: box scores, scrim teams, scrim result confirms and calling off a solo match only.
export async function isCommissioner(i, ctx, { moderators = false } = {}) {
  if (i.memberPermissions?.has(MANAGE_GUILD)) return true;
  const held = i.member?.roles?.cache;
  if (!held) return false;
  if (moderators && ctx.moderatorRoleId && held.has(ctx.moderatorRoleId)) return true;
  const roleId = await commissionerRoleId(ctx);
  return Boolean(roleId && held.has(roleId));
}

// ---------- errors ----------

export const errorText = err => (err instanceof UserError ? err.message
  : PERMISSION_CODES.includes(err?.code) ? 'The bot is missing a permission in this channel. Tell a commissioner.'
    : 'Something went wrong. Try again.');

// The private answer to a command or button that failed. Works whether or not the interaction
// was already answered, and never throws itself.
export async function replyError(i, err) {
  if (!(err instanceof UserError)) console.error(err);
  const content = errorText(err);
  try {
    if (i.deferred && !i.replied) await i.editReply({ content });
    else if (i.replied) await i.followUp({ content, flags: EPHEMERAL });
    else await i.reply({ content, flags: EPHEMERAL });
  } catch (failed) {
    console.error(`Could not send the error reply: ${failed.message}`);
  }
}

const logged = new Map();

// Logs a problem the first time it is seen under `key`, and again only when it changes, so a
// channel the bot cannot see is one line in the log instead of one every tick. `hint` says in
// plain words what to fix when Discord answered Missing Access or Missing Permissions.
export function logOnce(key, err, hint = '') {
  const seen = `${err?.code ?? ''} ${err?.message ?? err}`;
  if (logged.get(key) === seen) return false;
  logged.set(key, seen);
  if (PERMISSION_CODES.includes(err?.code) && hint) console.error(`${hint} (Discord: ${err.message})`);
  else console.error(`${key}:`, err);
  return true;
}
// The tick worked: the next failure under this key is reported again.
export const clearLog = key => logged.delete(key);

// ---------- settings ----------

const settingCache = new WeakMap(); // db -> Map(key -> { value, at })

// A JSON value from the settings table, remembered for a minute so the timers do not ask the
// database for the same channel id on every tick. Only a saved value is remembered: one that is
// not set yet is looked up each time, so it counts as soon as it is saved.
export async function cachedSetting(db, key, ms = 60_000) {
  let cache = settingCache.get(db);
  if (!cache) settingCache.set(db, cache = new Map());
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.value;
  const row = await db.get('SELECT value FROM settings WHERE key = ?', key);
  if (!row) return null;
  const value = JSON.parse(row.value);
  cache.set(key, { value, at: Date.now() });
  return value;
}

export async function saveSetting(db, key, value) {
  await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  settingCache.get(db)?.delete(key);
}

// ---------- the startup check ----------

const CANNOT = 'cannot see or send: fix permissions';

async function channelState(client, id) {
  if (!id) return 'not set';
  try {
    const channel = await client.channels.fetch(id);
    const me = channel?.guild?.members?.me ?? client.user;
    const can = me && channel?.permissionsFor?.(me);
    if (!channel || (can && !can.has(VIEW_CHANNEL | SEND_MESSAGES | EMBED_LINKS))) return CANNOT;
    return 'ok';
  } catch {
    return CANNOT;
  }
}

// One block of lines for the log, after login.
//   features: [[name, on]]   channels: [[name, id]]   roles: [[name, id]] (roles the bot pings)
// Never throws: a check that fails is left out.
export async function startupReport(client, ctx, { features = [], channels = [], roles = [] } = {}) {
  const lines = ['Startup check:'];
  try {
    lines.push(`  Features: ${features.map(([name, on]) => `${name} ${on ? 'on' : 'off'}`).join(', ')}`);
    for (const [name, id] of channels) lines.push(`  ${name}: ${await channelState(client, id)}`);
    const warn = text => lines.push(`  Warning: ${text}`);
    if (!ctx.siteUrl) warn('SITE_URL is not set, so the bot\'s messages have no links to the site.');
    if (!ctx.guildId) warn('DISCORD_GUILD_ID is not set, so sign-ups cannot be matched to a Discord account and roles from website roster changes may go to the wrong server.');
    const commissioner = await commissionerRoleId(ctx).catch(() => '');
    if (!ctx.adminRoleId && !commissioner) warn('SCRIM_ADMIN_ROLE_ID is not set and there is no commissioner role, so a disputed scrim pings nobody. Set one, or run /roster autoroles.');
    if (ctx.queueChannelId && ctx.queueChannelId === ctx.soloChannelId) warn('The scrim queue and the solo queue share a channel. Give each its own channel (SCRIM_QUEUE_CHANNEL_ID, SOLO_QUEUE_CHANNEL_ID).');
    // A role that is not mentionable pings nobody unless the bot has Mention Everyone.
    const guild = (ctx.guildId && client.guilds?.cache?.get(ctx.guildId)) || client.guilds?.cache?.first?.();
    if (guild && !guild.members?.me?.permissions?.has(MENTION_EVERYONE)) {
      const silent = [...roles, ['Commissioner role', commissioner]].filter(([, id]) => id && guild.roles?.cache?.get(id)?.mentionable === false);
      if (silent.length) {
        warn(`The bot cannot ping ${[...new Set(silent.map(([name]) => name))].join(', ')}: give the bot's role the "Mention @everyone, @here, and All Roles" permission, or turn on "Allow anyone to @mention this role" for those roles.`);
      }
    }
  } catch (err) {
    lines.push(`  (the check stopped early: ${err.message})`);
  }
  return lines;
}
