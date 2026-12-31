// 2K stat cards: reading a card's mode and stats, the queue the bot works through, the profile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { connectLocal } from '../src/db-local.js';
import { createApp } from '../src/app.js';
import { myRegistration } from '../src/signup.js';
import { parseCard, readCard, settle, cardMode, readWaiting, MAX_UPLOAD } from '../src/statcards.js';

const png = (bytes = 40) => `data:image/png;base64,${Buffer.alloc(bytes, 7).toString('base64')}`;
const weekly = '0'.repeat(19) + '1'.repeat(4) + '0'.repeat(145);
const signup = (over = {}) => ({
  kind: 'signup', league: 'gleague', discordTag: 'cardguy', positions: ['PG'],
  blurb: 'Rec regular for three years, looking for a team.', tz: 'America/Chicago', weekly, images: [png(), png(60)], ...over,
});

// A row of a card: words placed left to right, 240 px apart, at height y.
const row = (y, words, size = 30) => ({
  words: words.map((text, i) => ({ text, x0: 40 + i * 240, x1: 40 + i * 240 + text.length * size * 0.6, y0: y, y1: y + size, confidence: 95 })),
});
// One line of ordinary text: words a space apart.
const line = (y, text, size = 30) => {
  let x = 40;
  return { words: text.split(' ').map(w => { const word = { text: w, x0: x, x1: x + w.length * size * 0.6, y0: y, y1: y + size, confidence: 95 }; x = word.x1 + size * 0.4; return word; }) };
};

async function site(env = {}) {
  const db = await connectLocal();
  const app = createApp({ db, env: { ADMIN_PASSWORD: 'pw', SESSION_SECRET: 's', ...env } });
  const server = createServer(app.handle);
  await new Promise(r => server.listen(0, r));
  const call = async (method, path, { admin = false, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { Cookie: admin ? app.auth.sessionCookie().split(';')[0] : '', ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, json: type.includes('json') ? await res.json() : null, bytes: type.includes('json') ? null : Buffer.from(await res.arrayBuffer()) };
  };
  return { db, call, close: () => server.close() };
}

test('the mode is the mode word that comes first on the card', () => {
  assert.equal(cardMode('REC CAREER STATS'), 'rec');
  assert.equal(cardMode('The City - stats'), 'city');
  assert.equal(cardMode('THE THEATER'), 'theater');
  assert.equal(cardMode('Proving Grounds'), 'proving');
  assert.equal(cardMode('Park MVPs Beaten'), '', 'that box is on every mode\'s screen');
  assert.equal(cardMode('PRO-AM SEASON'), 'proam');
  assert.equal(cardMode('Rec Center, formerly City'), 'rec');
  assert.equal(cardMode('RECORD 12-3'), '', 'a word that only starts like a mode is not one');
  assert.equal(cardMode('MyCAREER'), '');
});

test('a card with numbers over labels: each label takes the number above it', () => {
  const card = parseCard([
    line(30, 'REC CAREER STATS'),
    line(90, 'xX_SoulRunner_Xx PG 6\'4"', 22),
    row(170, ['21.4', '6.2', '4.1', '1.8', '0.3'], 44),
    row(245, ['PPG', 'APG', 'RPG', 'SPG', 'BPG'], 22),
    row(340, ['54.2%', '41.7%', '1,312', '62.5%', 'A-'], 44),
    { words: [...row(415, ['FG%', '3P%'], 22).words, ...line(415, 'GAMES PLAYED', 22).words.map(w => ({ ...w, x0: w.x0 + 480, x1: w.x1 + 480 })),
      ...line(415, 'WIN %', 22).words.map(w => ({ ...w, x0: w.x0 + 720, x1: w.x1 + 720 })), ...line(415, 'TEAMMATE GRADE', 22).words.map(w => ({ ...w, x0: w.x0 + 960, x1: w.x1 + 960 }))] },
  ]);
  assert.equal(card.mode, 'rec');
  assert.deepEqual(Object.fromEntries(card.stats.map(s => [s.label, s.value])), {
    PPG: '21.4', APG: '6.2', RPG: '4.1', SPG: '1.8', BPG: '0.3',
    'FG%': '54.2%', '3PT%': '41.7%', GP: '1312', 'WIN%': '62.5%', 'TEAMMATE GRADE': 'A-',
  });
});

test('labels over numbers, and label and number side by side', () => {
  const under = parseCard([line(20, 'CITY STATS'), row(100, ['WINS', 'LOSSES', 'PPG']), row(150, ['148', '61', '14.9'])]);
  assert.equal(under.mode, 'city');
  assert.deepEqual(under.stats, [{ label: 'WINS', value: '148' }, { label: 'LOSSES', value: '61' }, { label: 'PPG', value: '14.9' }]);

  const side = parseCard([line(20, 'Pro-Am'), line(80, 'Points Per Game: 18.2'), line(130, '7.5 APG'), row(180, ['RPG', '3.0', 'RECORD', '34-12'])]);
  assert.equal(side.mode, 'proam');
  assert.deepEqual(Object.fromEntries(side.stats.map(s => [s.label, s.value])), { PPG: '18.2', APG: '7.5', RPG: '3.0', RECORD: '34-12' });

  // A picture with no stats on it gives none.
  assert.deepEqual(parseCard([line(20, 'Thanks for watching my stream'), line(80, 'like and subscribe')]).stats, []);
  // Words that are not stats are not kept, whatever number is under them.
  assert.deepEqual(parseCard([row(10, ['BALL HANDLE', 'HOOPER', 'PPG']), row(60, ['88', '12', '9.5'])]).stats, [{ label: 'PPG', value: '9.5' }]);
  // Unsure words are left out.
  assert.deepEqual(parseCard([row(10, ['PPG', 'APG']), { words: row(60, ['9.9', '7.7']).words.map((w, i) => ({ ...w, confidence: i ? 95 : 10 })) }]).stats, [{ label: 'APG', value: '7.7' }]);
});

test('a number box read several ways: the reading most of them agree on', () => {
  assert.equal(settle('STEALS', ['', '11', '11', '1', '11']), '11');
  assert.equal(settle('STEALS', ['1', '11']), '', 'no agreement is no number');
  assert.equal(settle('FT%', ['63.4%', '63.49', '63.49', '63.49', '63.49']), '63.4%', 'a % read as a 9');
  assert.equal(settle('FT%', ['100.0', '100.0', '100.04']), '100.0%');
  assert.equal(settle('3PT%', ['71.1%', '7.1%', '7.1%', '171.1%']), '7.1%');
  assert.equal(settle('FOULS', ['007', '7']), '7');
});

// The slow one (about 40 seconds). `npm run test:fast` leaves it out by its name.
test('the real reader: Tesseract reads the sample cards and real 2K Card stats pages', { timeout: 120_000 }, async () => {
  const { readImage, stopOcr } = await import('../src/ocr.js');
  const screen = (gp, pts, reb, ast, tp, ft, stl, blk, win, fg, tov, pf) => ({
    GP: gp, POINTS: pts, REBOUNDS: reb, ASSISTS: ast, '3PT%': tp, 'FT%': ft, STEALS: stl, BLOCKS: blk, 'WIN%': win, 'FG%': fg, TURNOVERS: tov, FOULS: pf,
  });
  try {
    for (const [file, mode, some, exact] of [
      ['card-rec.png', 'rec', { PPG: '21.4', APG: '6.2', RPG: '4.1', SPG: '1.8', BPG: '0.3', 'FG%': '54.2%', '3PT%': '41.7%' }],
      ['card-city.png', 'city', { WINS: '148', LOSSES: '61', PPG: '14.9', APG: '3.3', RPG: '7.8' }],
      // Drawn in a browser and saved as JPEG: big numbers with small grey labels under them.
      ['card-rec-web.jpg', 'rec', { PPG: '24.1', APG: '5.6', RPG: '3.9', SPG: '2.1', 'FG%': '57.3%', '3PT%': '44.0%', GP: '412', 'WIN%': '68.2%', 'TEAMMATE GRADE': 'A' }],
      ['card-city-web.jpg', 'city', { WINS: '203', LOSSES: '77', PPG: '11.8', APG: '4.2', RPG: '6.5' }],
      // Real 2K Card stats pages, shrunk the way the upload form shrinks them (1600 px JPEG).
      // The mode is a logo; the overall, the build name and the streak boxes are not stats.
      ['screen-city.jpg', 'city', screen('32', '173', '25', '47', '58.3%', '0.0%', '11', '3', '46.9%', '58.5%', '19', '6'), true],
      ['screen-rec.jpg', 'rec', screen('529', '4760', '1359', '2421', '45.3%', '63.4%', '582', '393', '50.1%', '53.0%', '751', '380'), true],
      ['screen-theater.jpg', 'theater', screen('46', '307', '59', '77', '39.0%', '100.0%', '25', '25', '50.0%', '50.8%', '17', '7'), true],
      ['screen-proving.jpg', 'proving', screen('5', '37', '0', '0', '7.1%', '0.0%', '1', '5', '20.0%', '30.5%', '1', '4'), true],
    ]) {
      const card = await readCard(await readImage(readFileSync(new URL(`./fixtures/${file}`, import.meta.url))));
      assert.equal(card.mode, mode, file);
      const got = Object.fromEntries(card.stats.map(s => [s.label, s.value]));
      if (exact) assert.deepEqual(got, some, file);
      else for (const [label, value] of Object.entries(some)) assert.equal(got[label], value, `${file} ${label}`);
      assert.ok(card.stats.every(x => !/REC|CITY|CAREER/.test(x.label)), `${file}: the title is not a stat`);
    }
  } finally {
    await stopOcr();
  }
});

test('sign-up screenshots are read, and show on the profile', async () => {
  const { db, call, close } = await site({ SIGNUP: '1', STAT_CARDS: '1' });
  try {
    await call('POST', '/api/register', { body: signup() });
    const [reg] = (await call('GET', '/api/admin/registrations', { admin: true })).json;
    // Logged in under the name they typed, the site knows they are registered. A sign-up still
    // waiting from before sign-ups registered on their own says so.
    const account = { discord_id: '900', discord_name: 'CardGuy' };
    assert.deepEqual(await myRegistration(db, account), { status: 'approved', league: 'gleague' });
    await db.run("UPDATE registrations SET status = 'new'");
    assert.deepEqual(await myRegistration(db, account), { status: 'new', league: 'gleague' });
    await db.run("UPDATE registrations SET status = 'approved'");
    assert.equal(await myRegistration(db, { discord_id: '901', discord_name: 'someone else' }), null);

    // The reader is handed each waiting picture once: the first is a Rec card, the second is not a card.
    const seen = [];
    const read = async image => {
      seen.push(image.length);
      return image.length === 40
        ? { text: 'REC STATS', lines: [line(10, 'REC STATS'), row(60, ['PPG', 'APG']), row(110, ['21.4', '6.2'])] }
        : { text: 'a meme', lines: [line(10, 'a meme')] };
    };
    assert.equal(await readWaiting(db, read), 2);
    assert.equal(await readWaiting(db, read), 0, 'a card is read once');
    assert.deepEqual(seen, [40, 60]);
    // Looking again adds no rows and uses up no ids, also for a card that was removed.
    await db.run("UPDATE stat_cards SET status = 'removed' WHERE seq = (SELECT MAX(seq) FROM stat_cards)");
    const nextId = async () => (await db.get("SELECT last_value::int AS n FROM stat_cards_id_seq")).n;
    const before = await nextId();
    assert.equal(await readWaiting(db, read), 0);
    assert.deepEqual([await nextId(), (await db.get('SELECT COUNT(*)::int AS n FROM stat_cards')).n], [before, 2]);
    await db.run("UPDATE stat_cards SET status = 'unreadable' WHERE status = 'removed'");
    assert.deepEqual((await db.all('SELECT status, mode, player_id FROM stat_cards ORDER BY id')), [
      { status: 'read', mode: 'rec', player_id: 1 }, { status: 'unreadable', mode: '', player_id: 1 },
    ]);

    // The sign-up made the player; the next pass ties the cards to them.
    assert.equal(reg.status, 'approved');
    await readWaiting(db, read);
    const player = await db.get("SELECT id FROM players WHERE discord_tag = 'cardguy'");
    const profile = (await call('GET', `/api/players/${player.id}`)).json;
    assert.deepEqual(profile.cards.modes.map(m => [m.mode, m.name, m.stats]), [['rec', 'Rec', [{ label: 'PPG', value: '21.4' }, { label: 'APG', value: '6.2' }]]]);
    assert.equal(profile.cards.cards.length, 2);
    assert.ok(profile.cards.cards.every(c => c.signup));

    assert.deepEqual(await myRegistration(db, account), { status: 'approved', league: 'gleague' });
    // Their profile says they are registered.
    assert.equal(profile.registered, signup().league === 'premier' ? 'premier' : 'gleague');
    // The Registered Players page lists them with those stats and the league they signed up for.
    const board = (await call('GET', '/api/registered')).json;
    assert.deepEqual(board.modes, [{ mode: 'rec', name: 'Rec' }]);
    const mine = board.players.find(p => p.id === player.id);
    assert.deepEqual([mine.tag, mine.league, mine.team_id, mine.modes], ['cardguy', signup().league === 'premier' ? 'premier' : 'gleague', null, { rec: { PPG: '21.4', APG: '6.2' } }]);
    assert.equal((await call('GET', '/api/bootstrap')).json.me.stat_cards, true);
    // Signed to a team, they are still on it as registered, with that team.
    const team = await db.get('SELECT id FROM teams ORDER BY id LIMIT 1');
    await db.run('UPDATE roster_slots SET player_id = ? WHERE team_id = ? AND slot = (SELECT MIN(slot) FROM roster_slots WHERE team_id = ?)', player.id, team.id, team.id);
    assert.equal((await call('GET', '/api/registered')).json.players.find(p => p.id === player.id).team_id, team.id);
    // A free agent with no sign-up and no stats is listed while they have no team, not after.
    const { id: other } = await db.get("INSERT INTO players (discord_tag, free_agent) VALUES ('loosefa', TRUE) RETURNING id");
    assert.equal((await call('GET', '/api/registered')).json.players.find(p => p.id === other).league, '');
    await db.run('UPDATE roster_slots SET player_id = ? WHERE team_id = ? AND slot = (SELECT MAX(slot) FROM roster_slots WHERE team_id = ?)', other, team.id, team.id);
    assert.ok(!(await call('GET', '/api/registered')).json.players.some(p => p.id === other));
  } finally {
    close();
  }
});

test('profile uploads: owner or commissioner only, newest card wins, a card can be removed', async () => {
  const { db, call, close } = await site({ STAT_CARDS: '1' });
  try {
    const { id } = await db.get("INSERT INTO players (discord_tag) VALUES ('uploader') RETURNING id");
    const cards = `/api/players/${id}/cards`;
    assert.equal((await call('POST', cards, { body: { images: [png()] } })).status, 401, 'a visitor cannot upload');
    assert.equal((await call('POST', cards, { admin: true, body: { images: [] } })).status, 400);
    assert.equal((await call('POST', cards, { admin: true, body: { images: Array(MAX_UPLOAD + 1).fill(png()) } })).status, 400);
    assert.equal((await call('POST', cards, { admin: true, body: { images: ['data:image/svg+xml;base64,AAAA'] } })).status, 400);
    assert.equal((await call('POST', cards, { admin: true, body: { images: [png(41)] } })).status, 200);

    const cardOf = n => async () => ({ text: '', lines: [line(10, 'CITY'), row(60, ['PPG', n === 1 ? 'RPG' : 'APG']), row(110, [n === 1 ? '10.0' : '15.5', '4.0'])] });
    await readWaiting(db, cardOf(1));
    await call('POST', cards, { admin: true, body: { images: [png(42)] } });
    assert.equal((await call('GET', `/api/players/${id}`)).json.cards.cards[0].status, 'waiting');
    await readWaiting(db, cardOf(2));

    // Both cards are City: PPG comes from the newer one, RPG is still known from the older one.
    let profile = (await call('GET', `/api/players/${id}`)).json.cards;
    assert.deepEqual(profile.modes, [{ mode: 'city', name: 'City', updated: profile.modes[0].updated,
      stats: [{ label: 'PPG', value: '15.5' }, { label: 'RPG', value: '4.0' }, { label: 'APG', value: '4.0' }] }]);

    // A card the reader got stats from shows its screenshot to everyone; a picture that is not
    // read (yet) is for the owner and the commissioner. Removing the newer card brings the older figures back.
    const newest = profile.cards[0].id;
    assert.equal((await call('GET', `${cards}/${newest}/image`)).bytes.length, 42);
    await db.run("UPDATE stat_cards SET status = 'unreadable' WHERE id = ?", newest);
    assert.equal((await call('GET', `${cards}/${newest}/image`)).status, 401);
    assert.equal((await call('GET', `${cards}/${newest}/image`, { admin: true })).bytes.length, 42);
    await db.run("UPDATE stat_cards SET status = 'read' WHERE id = ?", newest);
    assert.equal((await call('DELETE', `${cards}/${newest}`)).status, 401);
    assert.equal((await call('DELETE', `${cards}/${newest}`, { admin: true })).status, 200);
    profile = (await call('GET', `/api/players/${id}`)).json.cards;
    assert.deepEqual(profile.modes[0].stats, [{ label: 'PPG', value: '10.0' }, { label: 'RPG', value: '4.0' }]);
    assert.equal(profile.cards.length, 1);

    // The reader got the mode wrong: the commissioner files the card under another one.
    const left = profile.cards[0].id;
    assert.equal((await call('PATCH', `${cards}/${left}`, { body: { mode: 'rec' } })).status, 401);
    assert.equal((await call('PATCH', `${cards}/${left}`, { admin: true, body: { mode: 'nonsense' } })).status, 400);
    assert.equal((await call('PATCH', `${cards}/${left}`, { admin: true, body: { mode: 'theater' } })).status, 200);
    assert.deepEqual((await call('GET', `/api/players/${id}`)).json.cards.modes.map(m => m.name), ['Theater']);

    // A screen with totals and games played also shows per-game figures.
    await call('POST', cards, { admin: true, body: { images: [png(43)] } });
    await readWaiting(db, async () => ({ text: '', lines: [line(10, 'THE REC'), row(60, ['Games', 'Points', 'Assists']), row(110, ['40', '500', '90'])] }));
    const rec = (await call('GET', `/api/players/${id}`)).json.cards.modes.find(m => m.mode === 'rec');
    assert.deepEqual(Object.fromEntries(rec.stats.map(x => [x.label, x.value])), { GP: '40', PPG: '12.5', APG: '2.3', POINTS: '500', ASSISTS: '90' });
  } finally {
    close();
  }
});

test('off without STAT_CARDS=1: profiles carry no cards and uploads are refused', async () => {
  const { db, call, close } = await site();
  try {
    assert.equal((await call('GET', '/api/registered')).status, 404);
    assert.equal((await call('GET', '/api/bootstrap')).json.me.stat_cards, undefined);
    const { id } = await db.get("INSERT INTO players (discord_tag) VALUES ('plain') RETURNING id");
    assert.equal((await call('GET', `/api/players/${id}`)).json.cards, undefined);
    assert.equal((await call('POST', `/api/players/${id}/cards`, { admin: true, body: { images: [png()] } })).status, 404);
  } finally {
    close();
  }
});
