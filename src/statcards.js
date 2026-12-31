// Stat cards: screenshots of a player's own 2K stat cards (Rec, City, Pro-Am), read with OCR and
// shown on their profile under "2K stats", apart from the league's own box score stats.
//
// Screenshots come from two places: the ones attached to a sign-up (src/signup.js), and ones a
// player uploads from their profile later. The Discord bot does the reading (bot/statcards.js,
// src/ocr.js), because OCR needs a long-lived process; the site only stores and shows. Nobody
// reviews a reading before it shows, so the profile owner and the commissioner can remove a card
// that was read wrong.
//
// Off unless STAT_CARDS=1.
import { UserError } from './league.js';
import { approvedSignups } from './signup.js';

export const statCardsOn = env => env?.STAT_CARDS === '1';

export const MODES = { rec: 'Rec', city: 'City', proam: 'Pro-Am', theater: 'Theater', proving: 'Proving Grounds', '': 'Other 2K stats' };
export const MAX_UPLOAD = 6;             // screenshots in one upload
export const MAX_CARDS = 12;             // a profile's own uploads; the oldest make room
export const IMAGE_MAX_BYTES = 450_000;  // each, after the page has shrunk it (same as sign-up)
export const BODY_MAX_BYTES = 4.2e6;

// ---------- reading a card ----------
// The OCR gives words with their place on the picture. A stats screen is a grid: each label has
// its number right under (or over) it, or label and number sit side by side.
//
// The screen this is tuned on is 2K's own "2K Card" stats page: the mode's logo on the left (The
// City, The Rec, The Theater, Proving Grounds) and twelve boxes on the right, label over number.
// For that screen the reader is asked again for each number box on its own (seen.value) and for
// the logo's colours (seen.colours), because one pass over the whole picture misses small
// numbers and cannot read the drawn logos.

const MODE_WORDS = [
  ['proam', /\bPRO[\s-]?AM\b/],
  ['proving', /\bPROVING\b|\bGROUNDS\b/],
  ['theater', /\bTHEAT(?:ER|RE)\b/],
  ['rec', /\bREC\b|\bREC\s?CENTER\b|\bRECREATION\b/],
  ['city', /\bCITY\b|\bSTREETBALL\b/],
];

// Which mode a card is for: the mode word that comes first in its text. '' when it has none.
// ("Park MVPs Beaten" is on every mode's screen, so Park says nothing.)
export function cardMode(text) {
  const upper = String(text ?? '').toUpperCase();
  let best = ['', Infinity];
  for (const [mode, re] of MODE_WORDS) {
    const at = upper.search(re);
    if (at >= 0 && at < best[1]) best = [mode, at];
  }
  return best[0];
}

// Different cards write the same stat differently; these all become the short form.
const SAME = new Map(Object.entries({
  'POINTS PER GAME': 'PPG', 'ASSISTS PER GAME': 'APG', 'REBOUNDS PER GAME': 'RPG', 'STEALS PER GAME': 'SPG',
  'BLOCKS PER GAME': 'BPG', 'TURNOVERS PER GAME': 'TOPG', 'GAMES PLAYED': 'GP', GAMES: 'GP',
  'FIELD GOAL%': 'FG%', 'FIELD GOAL PERCENTAGE': 'FG%', 'FG PCT': 'FG%',
  '3P%': '3PT%', '3PT PCT': '3PT%', '3 PT%': '3PT%', 'THREE POINT%': '3PT%', '3 POINT%': '3PT%',
  'FREE THROW%': 'FT%', 'FT PCT': 'FT%', 'WIN PERCENTAGE': 'WIN%', 'WIN PCT': 'WIN%', 'WINNING%': 'WIN%',
  '3 POINT': '3PT%', 'FREE THROW': 'FT%', 'FIELD GOAL': 'FG%',   // the "%" was not read
  W: 'WINS', L: 'LOSSES',
}));
// The twelve boxes of the 2K Card stats page. A picture with most of these is that page, and
// then nothing else on it is a stat (not the overall, the build name or the streak boxes).
const SCREEN = ['GP', 'POINTS', 'REBOUNDS', 'ASSISTS', '3PT%', 'FT%', 'STEALS', 'BLOCKS', 'WIN%', 'FG%', 'TURNOVERS', 'FOULS'];
// Everything that counts as a stat. Screens are full of other words with numbers near them
// (menus, badges, a photo's noise), and nobody checks a reading before it shows, so a label that
// is not in this list is not kept.
const STATS = new Set([...SCREEN, 'PPG', 'RPG', 'APG', 'SPG', 'BPG', 'TOPG', 'MPG', 'WINS', 'LOSSES', 'RECORD', 'PTS', 'REB', 'AST',
  'STL', 'BLK', 'TO', 'TOV', 'PF', 'MIN', 'FGM', 'FGA', '3PM', '3PA', 'FTM', 'FTA', '+/-', 'TEAMMATE GRADE', 'DOUBLE DOUBLES', 'TRIPLE DOUBLES']);
// On every mode's screen alike, so they say nothing about the mode they are filed under.
const NOT_STATS = new Set(['OVR', 'PARK MVPS BEATEN', 'LONGEST STREAK BROKEN', 'LONGEST STREAK HELD', 'STATS', 'STREAK BREAKER', '2K CARD']);

const VALUE = /^(?:\d[\d,]*(?:\.\d+)?\s?%?|\.\d+|\d+\s?-\s?\d+|[A-F][+-]?)$/;
const isValue = s => VALUE.test(s);

function cleanLabel(s) {
  const label = s.toUpperCase().replace(/[:.|]+$/, '').replace(/\s*%/g, '%').replace(/\s+/g, ' ').trim();
  return SAME.get(label) ?? label;
}
const known = s => SCREEN.includes(cleanLabel(s)) || SAME.has(cleanLabel(s));
// A label is a few words with letters in them: not a number, not a sentence, not a gamertag.
function isLabel(s) {
  if (isValue(s.trim())) return false;
  const label = cleanLabel(s);
  if (NOT_STATS.has(label)) return false;
  return label.length <= 24 && label.split(' ').length <= 4 && /^[A-Z0-9 %/+.#&-]+$/.test(label)
    && (/[A-Z].*[A-Z]/.test(label) || label === '+/-');
}
const cleanValue = s => s.replace(/\s+/g, '').replace(/,(?=\d{3}\b)/g, '');

// The reader makes several passes over a picture and each groups words into lines its own way,
// so lines are not trusted: every word found is pooled, a word found twice is kept once (the
// surer reading), and words at the same height are one row.
function rowsOf(lines) {
  const words = lines.flatMap(l => l.words ?? [])
    .filter(w => String(w.text ?? '').trim() && (w.confidence ?? 100) >= 35 && w.y1 > w.y0 && w.x1 > w.x0)
    .sort((x, y) => (y.confidence ?? 100) - (x.confidence ?? 100));
  const kept = [];
  for (const w of words) {
    const same = kept.some(k => {
      const wide = Math.min(k.x1, w.x1) - Math.max(k.x0, w.x0), high = Math.min(k.y1, w.y1) - Math.max(k.y0, w.y0);
      // The same word twice covers the same place; a "%" inside a word box drawn too wide is not that word.
      return wide > 0.5 * Math.max(k.x1 - k.x0, w.x1 - w.x0) && high > 0.3 * Math.min(k.y1 - k.y0, w.y1 - w.y0);
    });
    if (!same) kept.push(w);
  }
  const rows = [];
  for (const w of kept.sort((x, y) => (x.y0 + x.y1) - (y.y0 + y.y1))) {
    const row = rows.at(-1), seed = row?.[0];
    if (seed && Math.min(seed.y1, w.y1) - Math.max(seed.y0, w.y0) >= 0.5 * Math.min(seed.y1 - seed.y0, w.y1 - w.y0)) row.push(w);
    else rows.push([w]);
  }
  return rows;
}

// Words that sit close together are one cell ("GAMES PLAYED"); a wide gap starts the next cell.
function cells(row) {
  const words = [...row].sort((a, b) => a.x0 - b.x0);
  const heights = words.map(w => w.y1 - w.y0).sort((a, b) => a - b);
  const gap = Math.max(8, heights[Math.floor(heights.length / 2)]);
  const out = [];
  for (const w of words) {
    const last = out.at(-1);
    if (last && w.x0 - last.x1 < gap) Object.assign(last, { text: `${last.text} ${w.text.trim()}`, x1: w.x1, y0: Math.min(last.y0, w.y0), y1: Math.max(last.y1, w.y1) });
    else out.push({ text: w.text.trim(), x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1 });
  }
  return out;
}

const SIDE = /^(.*?[A-Za-z%])\s*[:\-–]?\s+(\d[\d,.]*\s?%?|[A-F][+-]?)$/;   // "PPG 21.4", "Grade: A-"
const SIDE_BACK = /^(\d[\d,.]*\s?%?)\s+([A-Za-z3].*)$/;                    // "21.4 PPG"

// lines: [{ words: [{ text, x0, x1, y0, y1, confidence }] }].
// Returns { mode, stats: [{ label, value }], labels } where labels are the label cells that were
// found, with their place ({ label, x0, x1, y0, y1 }), for readCard below.
export function parseCard(lines, text = '') {
  const rows = rowsOf(lines).map(cells);
  const stats = new Map();
  const put = (label, value) => {
    const l = cleanLabel(label);
    if (!stats.has(l) && stats.size < 40) stats.set(l, cleanValue(value));
  };

  const labels = [], values = [];
  for (const row of rows) {
    const loose = [];
    for (const c of row) {
      // "3 Point %" is a label that starts with a number, not "3" next to "Point %".
      const m = known(c.text) ? null : SIDE.exec(c.text), b = m || known(c.text) ? null : SIDE_BACK.exec(c.text);
      if (m && isLabel(m[1]) && isValue(m[2])) put(m[1], m[2]);
      else if (b && isLabel(b[2]) && isValue(b[1])) put(b[2], b[1]);
      else loose.push(c);
    }
    const kinds = loose.map(c => (isValue(c.text) ? 'v' : isLabel(c.text) ? 'l' : 'x'));
    const shape = kinds.join('');
    // Label and value side by side, all along the row.
    if (/^(lv)+$/.test(shape)) for (let i = 0; i < loose.length; i += 2) put(loose[i].text, loose[i + 1].text);
    else if (/^(vl)+$/.test(shape)) for (let i = 0; i < loose.length; i += 2) put(loose[i + 1].text, loose[i].text);
    else loose.forEach((c, i) => { if (kinds[i] === 'l') labels.push(c); else if (kinds[i] === 'v') values.push(c); });
  }

  // A label takes the number right under it, or right over it: the nearest one in line with it.
  // Whole card one way: whichever way pairs more labels.
  const pairs = dir => {
    const options = [];
    for (const label of labels) {
      const h = label.y1 - label.y0;
      for (const v of values) {
        const tall = Math.max(h, v.y1 - v.y0);
        const miss = Math.min(Math.abs(v.x0 - label.x0), Math.abs((v.x0 + v.x1) / 2 - (label.x0 + label.x1) / 2));
        const away = dir > 0 ? v.y0 - label.y1 : label.y0 - v.y1;
        if (away > -0.3 * h && away <= 3.5 * tall && miss <= Math.max(40, 3 * tall)) options.push({ label, v, away, miss });
      }
    }
    // The closest pairs first, so a title two rows up does not take a number from its own label.
    const found = [], used = new Set();
    for (const o of options.sort((x, y) => x.away - y.away || x.miss - y.miss)) {
      if (used.has(o.label) || used.has(o.v)) continue;
      used.add(o.label).add(o.v);
      found.push([o.label, o.v]);
    }
    return found.sort((x, y) => labels.indexOf(x[0]) - labels.indexOf(y[0])).map(([label, v]) => [label.text, v.text]);
  };
  const above = pairs(-1), below = pairs(1);
  for (const [label, value] of (below.length > above.length ? below : above)) put(label, value);

  const all = text || rows.map(r => r.map(c => c.text).join('  ')).join('\n');
  const screen = labels.filter(c => SCREEN.includes(cleanLabel(c.text)));
  const isScreen = screen.length >= 6;
  return {
    mode: cardMode(all.replace(/PARK MVPS? BEATEN/gi, '')),
    stats: [...stats].filter(([label]) => (isScreen ? SCREEN.includes(label) : STATS.has(label))).map(([label, value]) => ({ label, value })),
    labels: isScreen ? screen.map(c => ({ label: cleanLabel(c.text), x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1 })) : [],
  };
}

// The number in a box, from several readings of it: the one most of them agree on.
// A percentage on this screen always has one decimal ("63.4%"), which settles a "%" read as a digit.
export function settle(label, votes) {
  const tidy = raw => {
    let s = String(raw ?? '').replace(/\s+/g, '');
    if (label.endsWith('%')) {
      s = s.replace(/%$/, '');
      const m = /^(\d{1,3}\.\d)\d?$/.exec(s);
      return m && Number(m[1]) <= 100 ? `${m[1]}%` : '';
    }
    return /^\d{1,6}$/.test(s) ? String(Number(s)) : '';
  };
  const count = new Map();
  for (const v of votes.map(tidy).filter(Boolean)) count.set(v, (count.get(v) ?? 0) + 1);
  const [best, second] = [...count].sort((a, b) => b[1] - a[1]);
  return best && best[1] >= 2 && best[1] > (second?.[1] ?? 0) ? best[0] : '';
}

// The mode of a 2K Card screen from its logo, which sits left of the boxes. The City and The Rec
// are plain letters the reader can read; The Theater and Proving Grounds are drawn, and are told
// apart by colour (Proving Grounds is the yellow one, The Theater is white with no colour).
async function screenMode(seen, card) {
  const left = Math.min(...card.labels.map(l => l.x0));
  const ys = [...new Set(card.labels.map(l => Math.round(l.y0)))].sort((a, b) => a - b);
  const top = ys[0], pitch = (ys.find(y => y - top > 3 * (card.labels[0].y1 - card.labels[0].y0)) ?? top + 140) - top;
  const band = { x0: 0, x1: left - 0.15 * pitch, y0: top - 0.5 * pitch, y1: top + 0.6 * pitch };
  const words = seen.lines.flatMap(l => l.words ?? []).filter(w => w.x1 < band.x1 && w.y1 > band.y0 - pitch && w.y0 < band.y1 + pitch);
  const byWord = cardMode(words.map(w => w.text).join(' ').replace(/[^A-Za-z ]/g, ' '));
  if (byWord) return byWord;
  if (!seen.colours || band.x1 < 40) return '';
  const c = await seen.colours(band);
  if (c.yellow >= 0.008 && c.red < 0.02) return 'proving';
  if (c.red < 0.005 && c.yellow < 0.004 && c.white >= 0.03) return 'theater';
  // Both red: The City has a white "THE" over it, The Rec is red all through.
  if (c.red >= 0.05) return c.white >= 0.015 ? 'city' : 'rec';
  return '';
}

// seen: what the reader got from one picture ({ text, lines }, and from the real reader also
// value(box) and colours(box); src/ocr.js). Returns { mode, stats }.
export async function readCard(seen) {
  const card = parseCard(seen.lines, seen.text);
  if (!card.labels.length) return { mode: card.mode, stats: card.stats };
  const first = new Map(card.stats.map(s => [s.label, s.value]));
  const stats = [];
  for (const label of SCREEN) {
    const box = card.labels.find(l => l.label === label);
    if (!box) continue;
    const votes = seen.value ? await seen.value(box) : [];
    const value = settle(label, votes) || settle(label, [first.get(label), first.get(label)]);
    if (value) stats.push({ label, value });
  }
  return { mode: (await screenMode(seen, card)) || card.mode, stats };
}

// ---------- the queue (bot/statcards.js) ----------

// Sign-up screenshots that are not cards yet become waiting cards, and cards of an approved
// sign-up are tied to its player record. Only pictures with no card are inserted: a row that
// runs into ON CONFLICT still uses up an id, and this runs on every tick. (A removed card is
// still a row, so it is not queued again.)
export async function queueSignupCards(db) {
  await db.run(`INSERT INTO stat_cards (registration_id, seq, mime)
    SELECT i.registration_id, i.seq, i.mime FROM registration_images i
    WHERE NOT EXISTS (SELECT 1 FROM stat_cards c WHERE c.registration_id = i.registration_id AND c.seq = i.seq)
    ON CONFLICT DO NOTHING`);
  const loose = await db.all(`SELECT DISTINCT r.id, r.data FROM stat_cards c
    JOIN registrations r ON r.id = c.registration_id
    WHERE c.player_id IS NULL AND r.status = 'approved'`);
  for (const r of loose) {
    const tag = JSON.parse(r.data).discordTag ?? '';
    const player = await db.get(`SELECT p.id FROM players p WHERE lower(p.discord_tag) = lower(?)
      OR EXISTS (SELECT 1 FROM player_aliases a WHERE a.player_id = p.id AND lower(a.alias) = lower(?)) ORDER BY p.id LIMIT 1`, tag, tag);
    if (player) await db.run('UPDATE stat_cards SET player_id = ? WHERE registration_id = ? AND player_id IS NULL', player.id, r.id);
  }
}

// The next cards to read, oldest first, each with its picture.
export async function waitingCards(db, limit = 3) {
  const rows = await db.all(`SELECT c.id, COALESCE(c.image, i.image) AS image FROM stat_cards c
    LEFT JOIN registration_images i ON i.registration_id = c.registration_id AND i.seq = c.seq
    WHERE c.status = 'waiting' ORDER BY c.id LIMIT ?`, limit);
  return rows.map(r => ({ id: r.id, image: r.image ? Buffer.from(r.image) : null }));
}

// reading: { mode, stats, text } from parseCard, or null when the picture could not be read.
export async function saveReading(db, id, reading) {
  const ok = Boolean(reading?.stats?.length);
  await db.run(`UPDATE stat_cards SET status = ?, mode = ?, stats = ?, text = ?,
    read_at = to_char(timezone('utc', now()), 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?`,
  ok ? 'read' : 'unreadable', reading?.mode ?? '', JSON.stringify(ok ? reading.stats : []), String(reading?.text ?? '').slice(0, 4000), id);
}

// Reads every waiting card. read(image) -> { lines, text } (src/ocr.js, or a fake in tests).
export async function readWaiting(db, read, limit = 3) {
  await queueSignupCards(db);
  const cards = await waitingCards(db, limit);
  for (const card of cards) {
    let reading = null;
    try {
      if (card.image) {
        const seen = await read(card.image);
        reading = { ...(await readCard(seen)), text: seen.text };
      }
    } catch (err) {
      reading = { mode: '', stats: [], text: `Could not be read: ${err.message}` };
    }
    await saveReading(db, card.id, reading);
  }
  return cards.length;
}

// ---------- the profile ----------

// The order stats are shown in; anything else follows in the order it was read.
const ORDER = ['GP', 'WINS', 'LOSSES', 'WIN%', 'PPG', 'RPG', 'APG', 'SPG', 'BPG', 'TOPG', 'FG%', '3PT%', 'FT%'];
// A screen with totals and games played also gets per-game figures, worked out here.
const PER_GAME = [['POINTS', 'PPG'], ['REBOUNDS', 'RPG'], ['ASSISTS', 'APG'], ['STEALS', 'SPG'], ['BLOCKS', 'BPG'], ['TURNOVERS', 'TOPG']];
const rank = label => (ORDER.includes(label) ? ORDER.indexOf(label) : ORDER.length);

// Read cards (newest first) as one block per mode: each stat from the newest card that has it,
// plus per-game figures where the screen gave totals and games played.
function modeBlocks(rows) {
  const modes = new Map();
  for (const r of rows) {
    const block = modes.get(r.mode) ?? modes.set(r.mode, { mode: r.mode, name: MODES[r.mode] ?? MODES[''], updated: r.read_at, stats: new Map() }).get(r.mode);
    for (const s of JSON.parse(r.stats)) if (!block.stats.has(s.label)) block.stats.set(s.label, s.value);
  }
  const order = Object.keys(MODES);
  return [...modes.values()].sort((a, b) => order.indexOf(a.mode) - order.indexOf(b.mode)).map(b => {
    const gp = Number(b.stats.get('GP'));
    for (const [total, each] of PER_GAME) {
      if (gp > 0 && /^\d+$/.test(b.stats.get(total) ?? '') && !b.stats.has(each)) b.stats.set(each, (Number(b.stats.get(total)) / gp).toFixed(1));
    }
    return { ...b, stats: [...b.stats].map(([label, value]) => ({ label, value })).sort((x, y) => rank(x.label) - rank(y.label)) };
  });
}

// What a profile shows: one block per mode, each stat from the newest card that has it.
// cards: every card of the player (no pictures), newest first, for the owner to manage.
export async function playerCards(db, playerId) {
  const rows = await db.all(`SELECT id, status, mode, stats, created_at, read_at, (registration_id IS NOT NULL) AS signup
    FROM stat_cards WHERE player_id = ? AND status <> 'removed' ORDER BY id DESC`, playerId);
  return {
    modes: modeBlocks(rows.filter(x => x.status === 'read')),
    cards: rows.map(r => ({ id: r.id, status: r.status, mode: r.mode, name: MODES[r.mode] ?? MODES[''], count: JSON.parse(r.stats).length, signup: r.signup, created_at: r.created_at })),
  };
}

async function ownProfile(db, playerId, actor) {
  const player = await db.get('SELECT id, discord_id FROM players WHERE id = ?', playerId);
  if (!player) throw new UserError('Player not found.', 404);
  if (!actor.commissioner && (!actor.discordId || player.discord_id !== actor.discordId)) throw new UserError('You can only change your own profile. Claim it first.', 403);
  return player;
}

// New screenshots from the profile page. They wait for the bot to read them.
export async function addCards(db, playerId, actor, body) {
  await ownProfile(db, playerId, actor);
  const list = Array.isArray(body.images) ? body.images : [];
  if (!list.length) throw new UserError('Choose at least one screenshot.');
  if (list.length > MAX_UPLOAD) throw new UserError(`At most ${MAX_UPLOAD} screenshots at a time.`);
  const images = list.map(item => {
    // No SVG: an SVG can carry script, and these are served from the site's own origin.
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(item ?? ''));
    if (!m) throw new UserError('Screenshots must be PNG, JPG or WebP images.');
    const image = Buffer.from(m[2], 'base64');
    if (image.length > IMAGE_MAX_BYTES) throw new UserError('One of the screenshots is too large.', 413);
    return { mime: m[1], image };
  });
  await db.tx(async t => {
    for (const img of images) await t.run('INSERT INTO stat_cards (player_id, mime, image) VALUES (?, ?, ?)', playerId, img.mime, img.image);
    // Only the newest uploads are kept; cards from the sign-up are not counted.
    await t.run(`DELETE FROM stat_cards WHERE player_id = ? AND registration_id IS NULL AND id NOT IN
      (SELECT id FROM stat_cards WHERE player_id = ? AND registration_id IS NULL ORDER BY id DESC LIMIT ?)`, playerId, playerId, MAX_CARDS);
  });
  return { ok: true, added: images.length };
}

// Takes a card (and what was read from it) off the profile. A sign-up's own screenshot stays
// with the sign-up in the Commissioner's Desk; only its reading goes.
export async function removeCard(db, playerId, actor, cardId) {
  await ownProfile(db, playerId, actor);
  const card = await db.get('SELECT id, registration_id FROM stat_cards WHERE id = ? AND player_id = ?', cardId, playerId);
  if (!card) throw new UserError('That card is not on this profile.', 404);
  if (card.registration_id) await db.run("UPDATE stat_cards SET status = 'removed', stats = '[]' WHERE id = ?", cardId);
  else await db.run('DELETE FROM stat_cards WHERE id = ?', cardId);
  return { ok: true };
}

// The reader could not tell the mode, or got it wrong: the owner or the commissioner says which it is.
export async function setCardMode(db, playerId, actor, cardId, mode) {
  await ownProfile(db, playerId, actor);
  if (!Object.hasOwn(MODES, mode)) throw new UserError('Unknown mode.');
  const done = await db.run("UPDATE stat_cards SET mode = ? WHERE id = ? AND player_id = ? AND status = 'read'", mode, cardId, playerId);
  if (!done.changes) throw new UserError('That card is not on this profile.', 404);
  return { ok: true };
}

// The screenshot behind a card. One the reader got stats from shows on the profile, for everyone
// (scouting). Any other picture (not read yet, or not a stat card) is for the profile's owner
// and the commissioner only. actor: a function, called only when the picture is not public.
export async function readCardImage(db, playerId, actor, cardId) {
  const row = await db.get(`SELECT c.status, COALESCE(NULLIF(c.mime, ''), i.mime) AS mime, COALESCE(c.image, i.image) AS image FROM stat_cards c
    LEFT JOIN registration_images i ON i.registration_id = c.registration_id AND i.seq = c.seq
    WHERE c.id = ? AND c.player_id = ? AND c.status <> 'removed'`, cardId, playerId);
  if (row?.status !== 'read') await ownProfile(db, playerId, await actor());
  if (!row?.image) throw new UserError('Screenshot not found.', 404);
  return { mime: row.mime, data: Buffer.from(row.image), cache: 'private, max-age=3600' };
}

// ---------- the Registered Players page ----------

// Everyone with an approved sign-up (on a team or not), plus anyone without a team who is in the
// free agent pool or has 2K stats read from a screenshot: who they are, their team, and their
// stats per mode. Players check here that they are registered; owners scout here before the
// draft. Public, like the profiles the same numbers already show on.
// league: what their sign-up asked for ('' = no approved sign-up). team_id: null = free agent.
export async function registeredBoard(db) {
  const [players, cards, signups] = await Promise.all([
    db.all(`SELECT p.id, p.discord_tag AS tag, p.discord_id, p.positions, p.free_agent, p.photo_version,
        (SELECT MIN(s.team_id) FROM roster_slots s WHERE s.player_id = p.id) AS team_id
      FROM players p ORDER BY lower(p.discord_tag)`),
    db.all("SELECT player_id, mode, stats, read_at FROM stat_cards WHERE status = 'read' AND player_id IS NOT NULL ORDER BY id DESC"),
    approvedSignups(db),
  ]);
  const byPlayer = new Map();
  for (const c of cards) (byPlayer.get(c.player_id) ?? byPlayer.set(c.player_id, []).get(c.player_id)).push(c);
  const list = players
    .map(p => ({ ...p, league: signups.league(p) }))
    .filter(p => p.league || (p.team_id === null && (p.free_agent || byPlayer.has(p.id))))
    .map(p => ({
      id: p.id, tag: p.tag, positions: p.positions, photo_version: p.photo_version, league: p.league, team_id: p.team_id,
      modes: Object.fromEntries(modeBlocks(byPlayer.get(p.id) ?? []).map(b => [b.mode, Object.fromEntries(b.stats.map(s => [s.label, s.value]))])),
    }));
  const seen = new Set(list.flatMap(p => Object.keys(p.modes)));
  return { modes: Object.keys(MODES).filter(m => seen.has(m)).map(m => ({ mode: m, name: MODES[m] })), players: list };
}
