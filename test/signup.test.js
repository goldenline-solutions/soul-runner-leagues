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
