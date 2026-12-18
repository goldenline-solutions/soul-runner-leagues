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
import { UserError } from './league.js';
import { validTz } from './tz.js';
import { POSITIONS } from './solo.js';
import { declareSignup } from './draft.js';

export const signupOn = env => env?.SIGNUP === '1';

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

export async function saveSignup(db, body) {
  const { data, images } = readSignup(body);
  return db.tx(async t => {
    const { id } = await t.get("INSERT INTO registrations (kind, data) VALUES ('player', ?) RETURNING id", JSON.stringify(data));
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
}
