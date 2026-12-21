// Player sign-up: what the form must contain, screenshots, the commissioner's view, approving.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connectLocal } from '../src/db-local.js';
import { createApp } from '../src/app.js';
import { readSignup, IMAGE_MAX_BYTES, MAX_IMAGES } from '../src/signup.js';

const png = (bytes = 40) => `data:image/png;base64,${Buffer.alloc(bytes, 7).toString('base64')}`;
const weekly = '0'.repeat(19) + '1'.repeat(4) + '0'.repeat(145); // Sunday 7 PM to 11 PM
const good = (over = {}) => ({
  kind: 'signup', league: 'premier', discordTag: '  newguy  ', positions: ['SG', 'PG', 'QB'],
  blurb: 'Five years of 2K, pass first, looking for a steady team.', referral: 'olive told me',
  tz: 'America/Chicago', weekly, images: [png(), png(60)], ...over,
});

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

test('a sign-up needs a league, a tag, positions, a blurb and marked hours', () => {
  const { data, images } = readSignup(good());
  assert.deepEqual(data, {
    form: 'signup', league: 'premier', discordTag: 'newguy', positions: 'PG, SG',
    blurb: 'Five years of 2K, pass first, looking for a steady team.', referral: 'olive told me', tz: 'America/Chicago', weekly,
  });
  assert.equal(images.length, 2);
  assert.equal(readSignup(good({ referral: undefined, images: undefined })).data.referral, '', 'the referral and screenshots are optional');

  assert.throws(() => readSignup(good({ league: 'nba' })), /Premier League or the G-League/);
  assert.throws(() => readSignup(good({ discordTag: ' ' })), /Discord tag/);
  assert.throws(() => readSignup(good({ positions: ['QB'] })), /at least one position/);
  assert.throws(() => readSignup(good({ blurb: 'hi' })), /about yourself/);
  assert.throws(() => readSignup(good({ tz: 'Mars/Olympus' })), /time zone/);
  assert.throws(() => readSignup(good({ weekly: '0'.repeat(168) })), /hours you can usually play/);
  assert.throws(() => readSignup(good({ weekly: '1' })), /not valid/);
  assert.throws(() => readSignup(good({ images: Array(MAX_IMAGES + 1).fill(png()) })), /At most/);
  assert.throws(() => readSignup(good({ images: ['data:image/svg+xml;base64,AAAA'] })), /PNG, JPG or WebP/);
  assert.throws(() => readSignup(good({ images: [png(IMAGE_MAX_BYTES + 1)] })), /too large/);
});

test('the site: off without SIGNUP=1; on, a sign-up reaches the commissioner with its screenshots', async () => {
  const off = await site();
  assert.equal((await off.call('GET', '/api/bootstrap')).json.me.signup, false);
  assert.equal((await off.call('POST', '/api/register', { body: good() })).status, 404);
  off.close();

  const { db, call, close } = await site({ SIGNUP: '1' });
  try {
    assert.equal((await call('GET', '/api/bootstrap')).json.me.signup, true);
    assert.equal((await call('POST', '/api/register', { body: good({ league: '' }) })).status, 400);
    assert.equal((await call('POST', '/api/register', { body: good({ website: 'spam.example' }) })).status, 200, 'the honeypot answers politely');
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM registrations')).n, 0, 'and saves nothing');
    assert.equal((await call('POST', '/api/register', { body: good() })).status, 200);

    // Only the commissioner sees sign-ups and their screenshots.
    assert.equal((await call('GET', '/api/admin/registrations')).status, 401);
    const [reg] = (await call('GET', '/api/admin/registrations', { admin: true })).json;
    assert.equal(reg.kind, 'player');
    assert.equal(reg.images, 2);
    assert.equal(reg.data.league, 'premier');
    assert.equal((await call('GET', `/api/admin/registrations/${reg.id}/images/1`)).status, 401);
    const shot = await call('GET', `/api/admin/registrations/${reg.id}/images/2`, { admin: true });
    assert.equal(shot.type, 'image/png');
    assert.equal(shot.bytes.length, 60);
    assert.equal((await call('GET', `/api/admin/registrations/${reg.id}/images/3`, { admin: true })).status, 404);

    // The answer carries the server's invite link, when one is set and it is a Discord invite.
    assert.equal((await call('POST', '/api/register', { body: { ...good(), website: 'x' } })).json.invite, undefined);
    const { inviteUrl } = await import('../src/signup.js');
    assert.equal(inviteUrl({ DISCORD_INVITE_URL: 'https://discord.gg/abc123' }), 'https://discord.gg/abc123');
    assert.equal(inviteUrl({ DISCORD_INVITE_URL: 'https://evil.test/discord.gg/abc' }), '');
    assert.equal(inviteUrl({}), '');

    // Approving adds the player with their positions and weekly hours.
    assert.equal((await call('PATCH', `/api/admin/registrations/${reg.id}`, { admin: true, body: { status: 'approved' } })).status, 200);
    const player = await db.get("SELECT id, positions FROM players WHERE discord_tag = 'newguy'");
    assert.equal(player.positions, 'PG,SG');
    assert.deepEqual(await db.get('SELECT tz, weekly FROM player_availability WHERE player_id = ?', player.id), { tz: 'America/Chicago', weekly });

    // A second sign-up by the same player never replaces what the record already has.
    await call('POST', '/api/register', { body: good({ discordTag: 'newguy', positions: ['C'], tz: 'America/Denver', images: [] }) });
    const [again] = (await call('GET', '/api/admin/registrations', { admin: true })).json;
    await call('PATCH', `/api/admin/registrations/${again.id}`, { admin: true, body: { status: 'approved' } });
    assert.equal((await db.get('SELECT positions FROM players WHERE id = ?', player.id)).positions, 'PG,SG');
    assert.equal((await db.get('SELECT tz FROM player_availability WHERE player_id = ?', player.id)).tz, 'America/Chicago');

    // Approve all: every new player registration at once; sponsors are left alone.
    await call('POST', '/api/register', { body: good({ discordTag: 'bulk1', images: [] }) });
    await call('POST', '/api/register', { body: good({ discordTag: 'bulk2', images: [] }) });
    await call('POST', '/api/register', { body: { kind: 'sponsor', name: 'Waits', email: 'w@b.co', description: 'Hats' } });
    assert.equal((await call('POST', '/api/admin/registrations/approve-players')).status, 401);
    assert.deepEqual((await call('POST', '/api/admin/registrations/approve-players', { admin: true })).json, { ok: true, approved: 2 });
    assert.equal((await db.get("SELECT COUNT(*)::int AS n FROM players WHERE discord_tag IN ('bulk1', 'bulk2')")).n, 2);
    assert.equal((await db.get("SELECT status FROM registrations WHERE kind = 'sponsor'")).status, 'new');

    // The old forms still work next to it.
    assert.equal((await call('POST', '/api/register', { body: { kind: 'sponsor', name: 'Acme', email: 'a@b.co', description: 'Shoes' } })).status, 200);
  } finally {
    close();
  }
});

test('an approved sign-up is in the draft pool: for the draft being set up, and for the next one made', async () => {
  const { createDraft, state } = await import('../src/draft.js');
  const { db, call, close } = await site({ SIGNUP: '1', DRAFT: '1' });
  try {
    const approve = async tag => {
      await call('POST', '/api/register', { body: good({ discordTag: tag, images: [] }) });
      const [reg] = (await call('GET', '/api/admin/registrations', { admin: true })).json;
      assert.equal((await call('PATCH', `/api/admin/registrations/${reg.id}`, { admin: true, body: { status: 'approved' } })).status, 200);
    };
    const pool = async () => (await state(db, { viewer: { commissioner: true } })).pool.map(p => p.tag).sort();

    await approve('early');            // approved before any draft exists
    await call('POST', '/api/register', { body: good({ discordTag: 'waiting', images: [] }) });   // never approved
    await createDraft(db);
    assert.deepEqual(await pool(), ['early']);

    await approve('late');             // approved while the draft is being set up
    assert.deepEqual(await pool(), ['early', 'late']);

    // Once the draft is live, an approval no longer changes the pool.
    await db.run("UPDATE drafts SET status = 'live'");
    await approve('toolate');
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM draft_entries')).n, 2);
  } finally {
    close();
  }
});

test('Discord: a new sign-up is posted once, with the Discord account, positions and referral only', async () => {
  const { tick, signupPayload } = await import('../bot/signup.js');
  const { db, call, close } = await site({ SIGNUP: '1' });
  try {
    const sent = [];
    const client = {
      channels: { fetch: async id => ({ send: async p => sent.push({ channel: id, ...p }) }) },
      guilds: { fetch: async () => ({ members: { search: async () => new Map([['77', { id: '77', user: { username: 'NewGuy' } }], ['78', { id: '78', user: { username: 'newguy2' } }]]) } }) },
    };
    const ctx = { db, guildId: 'g', siteUrl: 'https://league.test/', signupChannelId: '' };
    await call('POST', '/api/register', { body: good() });
    await call('POST', '/api/register', { body: { kind: 'sponsor', name: 'Acme', email: 'a@b.co', description: 'Shoes' } });

    await tick(client, ctx);
    assert.equal(sent.length, 0, 'nothing is posted until a channel is chosen');
    await db.run("INSERT INTO settings (key, value) VALUES ('signup_channel', '\"staff\"')");
    await tick(client, ctx);
    await tick(client, ctx);
    assert.equal(sent.length, 1, 'posted once; the sponsor form is not posted');
    assert.equal(sent[0].channel, 'staff');
    const text = sent[0].embeds[0].description;
    assert.match(sent[0].embeds[0].title, /Premier League/);
    assert.match(text, /<@77> \(newguy\)/);
    assert.match(text, /PG, SG/);
    assert.match(text, /olive told me/);
    assert.doesNotMatch(text, /Five years/, 'the blurb stays in the Desk');
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });

    // Approving links the player record to the account the bot found, and logs it for roles.
    const [reg] = (await call('GET', '/api/admin/registrations', { admin: true })).json.filter(r => r.kind === 'player');
    await call('PATCH', `/api/admin/registrations/${reg.id}`, { admin: true, body: { status: 'approved' } });
    const player = await db.get("SELECT id, discord_id FROM players WHERE discord_tag = 'newguy'");
    assert.equal(player.discord_id, '77');
    assert.equal((await db.get("SELECT COUNT(*)::int AS n FROM roster_moves WHERE player_id = ? AND action = 'claim'", player.id)).n, 1);

    // Approved before the bot looked: linked when the bot gets to it. An account in use is left alone.
    client.guilds.fetch = async () => ({ members: { search: async q => new Map(q.query === 'early' ? [['88', { id: '88', user: { username: 'early' } }]] : [['77', { id: '77', user: { username: 'copycat' } }]]) } });
    for (const tag of ['early', 'copycat']) {
      await call('POST', '/api/register', { body: good({ discordTag: tag, images: [] }) });
      const [r] = (await call('GET', '/api/admin/registrations', { admin: true })).json;
      await call('PATCH', `/api/admin/registrations/${r.id}`, { admin: true, body: { status: 'approved' } });
    }
    await tick(client, ctx);
    assert.equal((await db.get("SELECT discord_id FROM players WHERE discord_tag = 'early'")).discord_id, '88');
    assert.equal((await db.get("SELECT discord_id FROM players WHERE discord_tag = 'copycat'")).discord_id, null);
    assert.match(signupPayload({ league: 'gleague', discordTag: 'x_y', positions: 'C', referral: '' }).embeds[0].description, /x\\_y[\s\S]*not given/);
  } finally {
    close();
  }
});

test('starting over: clearing player links keeps players, rosters and team owners', async () => {
  const { playerLinks, clearPlayerLinks } = await import('../src/signup.js');
  const { db, close } = await site();
  try {
    const { id } = await db.get("INSERT INTO players (discord_tag, discord_id) VALUES ('linked', '123') RETURNING id");
    await db.run('INSERT INTO player_availability (player_id, tz, weekly) VALUES (?, ?, ?)', id, 'America/Chicago', weekly);
    await db.run("INSERT INTO availability_overrides (player_id, day, hours) VALUES (?, '2026-12-20', ?)", id, '0'.repeat(24));
    await db.run("INSERT INTO profile_claims (player_id, discord_id, discord_name) VALUES (?, '123', 'linked')", id);
    const team = await db.get('SELECT id FROM teams LIMIT 1');
    await db.run("INSERT INTO team_staff (team_id, discord_id, role) VALUES (?, '999', 'owner')", team.id);
    const players = (await db.get('SELECT COUNT(*)::int AS n FROM players')).n;

    const saved = await playerLinks(db);
    assert.deepEqual([saved.players.length, saved.player_availability.length, saved.availability_overrides.length, saved.profile_claims.length], [1, 1, 1, 1]);
    await clearPlayerLinks(db);
    const after = await playerLinks(db);
    assert.deepEqual([after.players.length, after.player_availability.length, after.availability_overrides.length, after.profile_claims.length], [0, 0, 0, 0]);
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM players')).n, players);
    assert.equal((await db.get("SELECT COUNT(*)::int AS n FROM team_staff WHERE discord_id = '999'")).n, 1);
  } finally {
    close();
  }
});

test('sign-ups with screenshots have a tighter limit per network than sign-ups without', async () => {
  const { db, call, close } = await site({ SIGNUP: '1' });
  try {
    for (let i = 0; i < 6; i++) assert.equal((await call('POST', '/api/register', { body: good({ discordTag: `shots${i}` }) })).status, 200);
    const seventh = await call('POST', '/api/register', { body: good({ discordTag: 'shots6' }) });
    assert.equal(seventh.status, 429);
    assert.match(seventh.json.error, /send without screenshots/);
    assert.equal((await call('POST', '/api/register', { body: good({ discordTag: 'shots6', images: [] }) })).status, 200, 'without screenshots it still goes through');
    assert.equal((await db.get('SELECT COUNT(*)::int AS n FROM registrations')).n, 7);
  } finally {
    close();
  }
});
