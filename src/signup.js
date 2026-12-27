// Player sign-up: the form a new player fills in on the Registration page. They choose the
// Premier League or the G-League, say when they can usually play (the same weekly grid as the
// Scheduling page), give their Discord tag, the positions they prefer, a few lines about
// themselves, who sent them, and can attach screenshots of their stats.
//
// A sign-up is a 'player' row in registrations (answers in its JSON, form: 'signup'), so it shows
// up in the Commissioner's Desk with the other registrations. Screenshots are in
// registration_images. Approving one adds the player to the league's players and copies their
// positions and weekly availability onto that record when it has none yet.
//
// Off unless SIGNUP=1; without it the Registration page keeps the old free agent form.
import { UserError, playerIdForTag } from './league.js';
import { validTz } from './tz.js';
import { POSITIONS } from './solo.js';
import { declareSignup } from './draft.js';

export const signupOn = env => env?.SIGNUP === '1';
// The server's invite link, shown after a sign-up is sent. Anything but a Discord invite is ignored.
export const inviteUrl = env => (/^https:\/\/(discord\.gg|discord\.com\/invite)\/[\w-]+$/.test(env?.DISCORD_INVITE_URL ?? '') ? env.DISCORD_INVITE_URL : '');

export const LEAGUES = { premier: 'Premier League', gleague: 'G-League' };
export const MAX_IMAGES = 6;
// Vercel refuses a request over 4.5 MB, and base64 adds a third: six screenshots of 450 KB fit.
export const IMAGE_MAX_BYTES = 450_000;   // each screenshot, after the page has shrunk it
export const BODY_MAX_BYTES = 4.2e6;      // the whole submission as JSON
const BLURB_MIN = 20, BLURB_MAX = 600;

const line = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// Checks a submission. Returns { data, images }: the answers to store and the decoded screenshots.
export function readSignup(body) {
  const discordTag = line(body.discordTag, 64);
  if (!discordTag) throw new UserError('Discord tag is required.');
  if (!Object.hasOwn(LEAGUES, body.league)) throw new UserError('Choose the Premier League or the G-League.');
  const wanted = Array.isArray(body.positions) ? body.positions.map(String) : [];
  const positions = POSITIONS.filter(p => wanted.includes(p));
  if (!positions.length) throw new UserError('Choose at least one position you prefer.');
  const blurb = String(body.blurb ?? '').trim().slice(0, BLURB_MAX);
  if (blurb.length < BLURB_MIN) throw new UserError('Tell us a little about yourself (a sentence or two).');
  if (!validTz(body.tz)) throw new UserError('Choose your time zone.');
  const weekly = String(body.weekly ?? '');
  if (!/^[01]{168}$/.test(weekly)) throw new UserError('The availability grid is not valid.');
  if (!weekly.includes('1')) throw new UserError('Mark the hours you can usually play.');

  const list = Array.isArray(body.images) ? body.images : [];
  if (list.length > MAX_IMAGES) throw new UserError(`At most ${MAX_IMAGES} screenshots.`);
  const images = list.map(item => {
    // No SVG: an SVG can carry script, and these are served from the site's own origin.
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(item ?? ''));
    if (!m) throw new UserError('Screenshots must be PNG, JPG or WebP images.');
    const image = Buffer.from(m[2], 'base64');
    if (image.length > IMAGE_MAX_BYTES) throw new UserError('One of the screenshots is too large.', 413);
    return { mime: m[1], image };
  });

  return {
    data: {
      form: 'signup', league: body.league, discordTag, positions: positions.join(', '), blurb,
      referral: line(body.referral, 200), tz: body.tz, weekly,
    },
    images,
  };
}

// A sign-up registers the player right away: no commissioner approval. It is saved as approved
// and the player record is made (or found by name) and filled in. A commissioner can still
// archive a sign-up in the Commissioner's Desk, which takes the player off the registered list.
export async function saveSignup(db, body) {
  const { data, images } = readSignup(body);
  return db.tx(async t => {
    const { id } = await t.get("INSERT INTO registrations (kind, status, data) VALUES ('player', 'approved', ?) RETURNING id", JSON.stringify(data));
    await applySignup(t, await playerIdForTag(t, data.discordTag), data);
    for (const [i, img] of images.entries()) {
      await t.run('INSERT INTO registration_images (registration_id, seq, mime, image) VALUES (?, ?, ?, ?)', id, i + 1, img.mime, img.image);
    }
    return { id, images: images.length };
  });
}

// One screenshot, for the Commissioner's Desk.
export async function readSignupImage(db, registrationId, seq) {
  const row = await db.get('SELECT mime, image FROM registration_images WHERE registration_id = ? AND seq = ?', registrationId, seq);
  if (!row) throw new UserError('Screenshot not found.', 404);
  return { mime: row.mime, data: Buffer.from(row.image), cache: 'private, max-age=3600' };
}

// How many screenshots each registration has: Map of registration id -> count.
export async function imageCounts(db) {
  return new Map((await db.all('SELECT registration_id, COUNT(*)::int AS n FROM registration_images GROUP BY registration_id'))
    .map(r => [r.registration_id, r.n]));
}

// A sign-up was approved and `playerId` is its player: fill in what that record does not have yet.
// Positions from Discord roles and availability the player saved themselves are never replaced.
export async function applySignup(t, playerId, data) {
  await t.run("UPDATE players SET positions = ? WHERE id = ? AND positions = ''", data.positions.replace(/\s/g, ''), playerId);
  await t.run('INSERT INTO player_availability (player_id, tz, weekly) VALUES (?, ?, ?) ON CONFLICT (player_id) DO NOTHING', playerId, data.tz, data.weekly);
  // And they are in the draft pool (src/draft.js) without having to declare.
  await declareSignup(t, playerId);
  await linkSignup(t, playerId, data.discordId);
}

// Links the player record to the Discord account the bot found for the tag they typed
// (bot/signup.js), like an approved profile claim: the move log row has the bot give them their
// roles. Nothing happens when the record or the account is already linked to something.
async function linkSignup(t, playerId, discordId) {
  if (!discordId) return false;
  const taken = await t.get('SELECT id FROM players WHERE discord_id = ? OR (id = ? AND discord_id IS NOT NULL) LIMIT 1', String(discordId), playerId);
  if (taken) return false;
  await t.run('UPDATE players SET discord_id = ? WHERE id = ?', String(discordId), playerId);
  await t.run("INSERT INTO roster_moves (player_id, discord_id, action, source) VALUES (?, ?, 'claim', 'site')", playerId, String(discordId));
  return true;
}

// The bot looked up a sign-up's Discord account ('' when the server has nobody by that name).
// A sign-up approved before the bot got to it is linked now.
export function saveSignupDiscord(db, registrationId, discordId) {
  return db.tx(async t => {
    const reg = await t.get('SELECT data, status FROM registrations WHERE id = ?', registrationId);
    if (!reg) return;
    const data = { ...JSON.parse(reg.data), discordId: String(discordId ?? '') };
    await t.run('UPDATE registrations SET data = ? WHERE id = ?', JSON.stringify(data), registrationId);
    if (reg.status !== 'approved' || !data.discordId) return;
    const player = await t.get('SELECT id FROM players WHERE lower(discord_tag) = lower(?)', data.discordTag);
    if (player) await linkSignup(t, player.id, data.discordId);
  });
}

// ---------- who is registered ----------
// A player is registered once their sign-up is approved. A sign-up belongs to a player by the
// Discord account the bot found for it, or by the name they typed.

const leagueOf = league => (league === 'premier' ? 'premier' : 'gleague');
const SIGNUPS = "r.kind = 'player' AND r.data::jsonb->>'form' = 'signup'";

// For a list of players: league(player) is 'premier', 'gleague' or '' (not registered).
// player: { tag, discord_id }.
export async function approvedSignups(db) {
  const rows = await db.all("SELECT data FROM registrations WHERE kind = 'player' AND status = 'approved' ORDER BY id");
  const byTag = new Map(), byAccount = new Map();
  for (const r of rows) {
    const data = JSON.parse(r.data);
    if (data.form !== 'signup') continue;
    if (data.discordTag) byTag.set(String(data.discordTag).toLowerCase(), leagueOf(data.league));
    if (data.discordId) byAccount.set(String(data.discordId), leagueOf(data.league));
  }
  return { league: p => (p.discord_id && byAccount.get(String(p.discord_id))) || byTag.get(p.tag.toLowerCase()) || '' };
}

// One player, for their profile: the league they are registered for, or ''.
export async function playerRegistration(db, playerId) {
  const row = await db.get(`SELECT r.data::jsonb->>'league' AS league FROM registrations r JOIN players p ON p.id = ?
    WHERE ${SIGNUPS} AND r.status = 'approved'
      AND (lower(r.data::jsonb->>'discordTag') = lower(p.discord_tag) OR (p.discord_id IS NOT NULL AND r.data::jsonb->>'discordId' = p.discord_id))
    ORDER BY r.id DESC LIMIT 1`, playerId);
  return row ? leagueOf(row.league) : '';
}

// The logged-in person's own sign-up: { status: 'approved' | 'new', league }, or null when they
// have none. An approved one wins over a newer one still waiting.
export async function myRegistration(db, user) {
  const row = await db.get(`SELECT r.status, r.data::jsonb->>'league' AS league FROM registrations r
    WHERE ${SIGNUPS} AND r.status IN ('new', 'approved')
      AND (r.data::jsonb->>'discordId' = ? OR lower(r.data::jsonb->>'discordTag') = lower(?)
        OR lower(r.data::jsonb->>'discordTag') = (SELECT lower(discord_tag) FROM players WHERE discord_id = ?))
    ORDER BY (r.status = 'approved') DESC, r.id DESC LIMIT 1`, user.discord_id, user.discord_name, user.discord_id);
  return row ? { status: row.status, league: leagueOf(row.league) } : null;
}

// ---------- the Discord post (bot/signup.js) ----------

// Sign-ups the bot has not posted yet, oldest first. Other registrations are never posted.
export async function signupsToAnnounce(db) {
  const rows = await db.all("SELECT id, data FROM registrations WHERE kind = 'player' AND NOT announced ORDER BY id");
  return rows.map(r => ({ id: r.id, ...JSON.parse(r.data) })).filter(r => r.form === 'signup');
}
export const markSignupAnnounced = (db, id) => db.run('UPDATE registrations SET announced = TRUE WHERE id = ?', id);

// ---------- starting over (scripts/clear-player-links.js) ----------

// What clearPlayerLinks removes, so it can be saved to a file first.
export async function playerLinks(db) {
  return {
    players: await db.all('SELECT id, discord_tag, discord_id FROM players WHERE discord_id IS NOT NULL ORDER BY id'),
    player_availability: await db.all('SELECT * FROM player_availability ORDER BY player_id'),
    availability_overrides: await db.all('SELECT * FROM availability_overrides'),
    profile_claims: await db.all('SELECT * FROM profile_claims ORDER BY id'),
  };
}

// Unlinks every player record from its Discord account and deletes every player's saved
// availability and profile claims. Players, rosters, stats and team owners are not touched.
export function clearPlayerLinks(db) {
  return db.tx(async t => {
    await t.run('DELETE FROM availability_overrides');
    await t.run('DELETE FROM player_availability');
    await t.run('DELETE FROM profile_claims');
    await t.run('UPDATE players SET discord_id = NULL WHERE discord_id IS NOT NULL');
  });
}
