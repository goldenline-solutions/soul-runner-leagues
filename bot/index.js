// Soul Runner Discord bot. Runs as its own long-lived process (npm run bot), next to the site:
// it uses the same database and the same src/ code, so a reading made here shows up on the site.
// Vercel can't host it (no long-lived processes); run it on any always-on machine.
//
// Each feature in ./ exports { commands, names, handle }, plus optionally `prefix` (the start of its
// button and modal ids) and `start(client, ctx)` (run once the bot is logged in). Add new ones to FEATURES.
import { resolve } from 'node:path';
import { Client, Events, GatewayIntentBits, PermissionFlagsBits as P } from 'discord.js';
import { root, loadEnv } from '../src/env.js';
import { connectPostgres, setup } from '../src/db.js';
import { ingestConfig } from '../src/ingest.js';
import boxscore from './boxscore.js';
import scrim from './scrim.js';
import solo from './solo.js';
import roster from './roster.js';
import gamenews from './gamenews.js';
import scheduleFeature, { channels as scheduleChannels, LEAGUE_CHOICES } from './schedule.js';
import { schedulingOn, leagueTz } from '../src/schedule.js';
import draftFeature, { channelId as draftChannel } from './draft.js';
import { draftOn } from '../src/draft.js';
import signupFeature, { channelId as signupChannel } from './signup.js';
import { signupOn } from '../src/signup.js';
import statCardsFeature from './statcards.js';
import { statCardsOn } from '../src/statcards.js';
import { startupReport } from './util.js';

const FEATURES = [boxscore, scrim, solo, roster, gamenews];
// What the scrim and solo queues need in their channels (the pinned live message, the private match
// threads), plus Manage Roles for the roster commands, and Mention Everyone so pings of roles that
// are not mentionable (team roles, the commissioner role) still notify people.
const PERMISSIONS = P.ManageRoles | P.ViewChannel | P.SendMessages | P.EmbedLinks | P.PinMessages | P.CreatePrivateThreads | P.SendMessagesInThreads | P.ManageThreads | P.MentionEveryone;

// `node bot/index.js .env.test` runs a second bot from another settings file (npm run bot:test):
// its own Discord application, server and database. Only that file is read, never .env as well.
const envFile = process.argv[2] || '.env';
loadEnv(resolve(root, envFile));
const env = process.env;
// Scheduling (/schedule, game time requests, game day previews) is on only with SCHEDULING=1.
if (schedulingOn(env)) FEATURES.push(scheduleFeature);
// The draft (/draft, pick announcements, the pick clock) is on only with DRAFT=1.
if (draftOn(env)) FEATURES.push(draftFeature);
// New player sign-ups are posted in a channel (/signup setup) only with SIGNUP=1.
if (signupOn(env)) FEATURES.push(signupFeature);
// Stat card screenshots (sign-ups and profile uploads) are read with OCR only with STAT_CARDS=1.
if (statCardsOn(env)) FEATURES.push(statCardsFeature);
if (!env.DISCORD_TOKEN) {
  console.error(`DISCORD_TOKEN is not set. Add the bot token to ${envFile} (see the Discord bot section of README.md).`);
  process.exit(1);
}

const db = env.DATABASE_URL
  ? connectPostgres(env.DATABASE_URL)
  // The embedded database is single-process: stop `npm start` first, or set DATABASE_URL.
  : await (await import('../src/db-local.js')).connectLocal(resolve(root, env.LOCAL_DB_DIR || 'data/pglite'));
if (env.DATABASE_URL) await setup(db);

const ctx = {
  db, ingest: ingestConfig(env), siteUrl: env.SITE_URL || '',
  queueChannelId: env.SCRIM_QUEUE_CHANNEL_ID || '', adminRoleId: env.SCRIM_ADMIN_ROLE_ID || '',
  soloChannelId: env.SOLO_QUEUE_CHANNEL_ID || '', freeAgentRoleId: env.FREE_AGENT_ROLE_ID || '',
  guildId: env.DISCORD_GUILD_ID || '', rosterChannelId: env.ROSTER_LOG_CHANNEL_ID || '', newsChannelId: env.GAME_NEWS_CHANNEL_ID || '',
  commissionerRoleId: env.COMMISSIONER_ROLE_ID || '', moderatorRoleId: env.MODERATOR_ROLE_ID || '', ownerRoleId: env.OWNER_ROLE_ID || '', captainRoleId: env.CAPTAIN_ROLE_ID || '',
  nudgeDaysBefore: /^[0-6]$/.test(env.NUDGE_DAYS_BEFORE ?? '') ? Number(env.NUDGE_DAYS_BEFORE) : 2, nudgeHour: /^([01]?\d|2[0-3])$/.test(env.NUDGE_HOUR ?? '') ? Number(env.NUDGE_HOUR) : 18,
  draftChannelId: env.DRAFT_CHANNEL_ID || '', signupChannelId: env.SIGNUP_CHANNEL_ID || '',
  autoNudge: env.SCHEDULE_NUDGES === '1',
  scheduleChannelId: env.SCHEDULE_CHANNEL_ID || '', gameDayChannelId: env.GAME_DAY_CHANNEL_ID || '',
  leagueTz: leagueTz(env), gameDayHour: Number(env.GAME_DAY_HOUR) >= 0 && Number(env.GAME_DAY_HOUR) <= 23 && env.GAME_DAY_HOUR !== '' && env.GAME_DAY_HOUR !== undefined ? Number(env.GAME_DAY_HOUR) : 10,
};
if (!ctx.ingest.apiKey) console.warn('OPENAI_API_KEY is not set: /boxscore will answer that screenshot reading is not set up.');

// Commands, buttons and forms arrive as interactions, so no privileged intents are needed.
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, async c => {
  console.log(`Logged in as ${c.user.tag} (settings: ${envFile}).`);
  console.log(env.DATABASE_URL ? 'Database: PostgreSQL (DATABASE_URL)' : `Database: embedded Postgres in ${env.LOCAL_DB_DIR || 'data/pglite'}`);
  console.log(`Invite link: https://discord.com/oauth2/authorize?client_id=${c.application.id}&scope=bot+applications.commands&permissions=${PERMISSIONS}`);
  await registerCommands(c);
  for (const f of FEATURES) f.start?.(c, ctx);
  await report(c);
});

// What is on, which channels the bot can use, and settings that quietly weaken something.
async function report(c) {
  try {
    const on = { scheduling: schedulingOn(env), draft: draftOn(env), 'sign-up': signupOn(env), 'stat cards': statCardsOn(env) };
    const channels = [
      ['Scrim queue channel (SCRIM_QUEUE_CHANNEL_ID)', ctx.queueChannelId], ['Solo queue channel (SOLO_QUEUE_CHANNEL_ID)', ctx.soloChannelId],
      ['Transactions channel (ROSTER_LOG_CHANNEL_ID)', ctx.rosterChannelId], ['Game news channel (GAME_NEWS_CHANNEL_ID)', ctx.newsChannelId],
    ];
    if (on.scheduling) {
      const general = await scheduleChannels(ctx);
      channels.push(['Game time requests channel (/schedule setup)', general.requests], ['Game day channel (/schedule setup)', general.gameday]);
      for (const l of LEAGUE_CHOICES) { // a league's own channels, when it has any
        const own = await scheduleChannels(ctx, l.value);
        if (own.requests && own.requests !== general.requests) channels.push([`Game time requests channel, ${l.name}`, own.requests]);
        if (own.gameday && own.gameday !== general.gameday) channels.push([`Game day channel, ${l.name}`, own.gameday]);
      }
    }
    if (on.draft) channels.push(['Draft channel (/draft setup)', await draftChannel(ctx)]);
    if (on['sign-up']) channels.push(['Sign-up channel (/signup setup)', await signupChannel(ctx)]);
    // The roles the bot pings: the scrim admin role, and each team's role (tip-off reminders, requests, the draft clock).
    const teamRoles = (await db.all('SELECT discord_role_id FROM teams WHERE discord_role_id IS NOT NULL')).map(t => ['team roles', t.discord_role_id]);
    const lines = await startupReport(c, ctx, { features: Object.entries(on), channels, roles: [['SCRIM_ADMIN_ROLE_ID', ctx.adminRoleId], ...teamRoles] });
    console.log(lines.join('\n'));
  } catch (err) {
    console.warn(`Startup check skipped: ${err.message}`);
  }
}

// With DISCORD_GUILD_ID the commands belong to that one server; without it, to every server the bot is in.
async function registerCommands(c) {
  const commands = FEATURES.flatMap(f => f.commands);
  const guildId = env.DISCORD_GUILD_ID;
  if (guildId && !c.guilds.cache.has(guildId)) {
    // Discord refuses server commands for a server the bot hasn't joined ("Missing Access").
    console.warn(`The bot is not in server ${guildId} yet. Open the invite link above and add it; commands register as soon as it joins.`);
    console.warn(`(If it is already in your server, DISCORD_GUILD_ID is wrong. It is in: ${[...c.guilds.cache.values()].map(g => `${g.name} ${g.id}`).join(', ') || 'no servers'}.)`);
    return;
  }
  try {
    await c.application.commands.set(commands, ...(guildId ? [guildId] : []));
    console.log(`${commands.length} commands registered${guildId ? ` in server ${guildId}` : ' globally'}.`);
  } catch (err) {
    console.error(`Could not register commands: ${err.message}`);
  }
}

client.on(Events.GuildCreate, guild => {
  if (guild.id === env.DISCORD_GUILD_ID && client.isReady()) registerCommands(client);
});

client.on(Events.InteractionCreate, async interaction => {
  // Commands (and their autocomplete) are routed by name, buttons and forms by their id prefix.
  const feature = FEATURES.find(f => (interaction.commandName
    ? f.names.includes(interaction.commandName)
    : f.prefix && interaction.customId?.startsWith(f.prefix)));
  if (!feature) return;
  try {
    await feature.handle(interaction, ctx);
  } catch (err) {
    console.error(err);
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await client.destroy();
    await db.close?.();
    process.exit(0);
  });
}

await client.login(env.DISCORD_TOKEN);
