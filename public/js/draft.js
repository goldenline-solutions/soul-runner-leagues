// The Draft page (#draft). Before the draft: a countdown, the order, the pool of prospects, and
// the buttons to declare, opt out, protect players and build a wish list. During it: who is on the
// clock, the pick clock, the prospects with their stats, the big board, and a full-screen reveal
// for every pick. Rules live in src/draft.js; the bot posts every pick in Discord too.
//
// The page asks the server for the draft every couple of seconds while it is live. The server
// answers "nothing changed" most of the time, so that is cheap.
import { store, esc, api, $, $$, setMsg, teamLogo, teamName } from './core.js';

const S = {
  el: null, data: null, offset: 0, seen: 0, polls: 0, timer: null, ticker: null,
  search: '', filter: 'all', sort: 'rank', armed: null, queueTeam: null, msg: '', msgKind: '',
  muted: localStorage.getItem('draftMuted') === '1', reveals: [], revealing: false, wasMine: false,
};

const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
const initials = tag => String(tag ?? '').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
const team = id => store.data.teamById.get(id);
const now = () => Date.now() + S.offset;
const pad = n => String(n).padStart(2, '0');
const pct = v => (v === null || v === undefined ? '—' : `${v}%`);
const hueOf = name => [...String(name)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const hue = id => `data-hue="${hueOf(teamName(id))}"`;
const photo = (p, cls = '') => (p.photo_version > 0
  ? `<img class="dp-photo ${cls}" src="/api/players/${p.player_id}/photo?v=${p.photo_version}" alt="" loading="lazy">`
  : `<span class="dp-photo dp-photo-empty ${cls}" aria-hidden="true">${esc(initials(p.tag))}</span>`);
// The positions a player plays (their Discord position roles), as small badges.
const posBadges = p => (p.positions?.length ? `<span class="pos-badges" aria-label="Plays ${esc(p.positions.join(', '))}">${p.positions.map(x => `<i>${esc(x)}</i>`).join('')}</span>` : '');
const fromLabel = p => (p.from_team_id ? `${esc(teamName(p.from_team_id))} · G-League` : 'Free agent');
const dateTime = iso => new Date(iso).toLocaleString(undefined, { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const toLocalInput = iso => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
};

export function draft() {
  return '<div class="draft" id="draftRoot"><div class="panel"><p class="muted">Loading the draft…</p></div></div>';
}

draft.after = async el => {
  stop();
  Object.assign(S, { el: $('#draftRoot', el), data: null, polls: 0, armed: null, msg: '' });
  S.el.onclick = onClick;
  S.el.oninput = e => {
    if (e.target.id !== 'dpSearch') return;
    S.search = e.target.value;
    drawPool();
  };
  S.el.onchange = onChange;
  await fetchState(true);
  S.ticker = setInterval(tick, 250);
  schedulePoll();
};

function stop() {
  clearTimeout(S.timer);
  clearInterval(S.ticker);
  S.timer = S.ticker = null;
}
const alive = () => Boolean(S.el && document.body.contains(S.el));

function schedulePoll() {
  clearTimeout(S.timer);
  if (!alive()) return stop();
  const d = S.data?.draft;
  const untilStart = d?.starts_at ? Date.parse(d.starts_at) - now() : Infinity;
  const wait = !d ? 30_000 : ['live', 'paused'].includes(d.status) ? 2_000 : d.status === 'open' ? (untilStart < 120_000 ? 3_000 : 20_000) : d.status === 'setup' ? 20_000 : 60_000;
  S.timer = setTimeout(async () => {
    if (!alive()) return stop();
    // Every tenth look asks for everything: rosters can change outside the draft.
    if (!document.hidden || ['live', 'paused'].includes(d?.status)) await fetchState(++S.polls % 10 === 0).catch(() => {});
    schedulePoll();
  }, wait);
}

async function fetchState(full = false) {
  const rev = !full && S.data?.draft ? `?rev=${S.data.draft.rev}` : '';
  const r = await api(`/api/draft${rev}`);
  S.offset = Date.parse(r.now) - Date.now();
  if (r.unchanged || !alive()) return;
  const prev = S.data;
  S.data = r;
  findReveals(prev, r);
  render();
}

// ---------- pick reveals ----------

// Which picks are new since the last look. The first look shows nothing (no replays on page load).
function findReveals(prev, next) {
  const last = Math.max(0, ...(next.picks ?? []).map(k => k.overall));
  if (!prev?.draft || prev.draft.id !== next.draft?.id) { S.seen = last; return; }
  const fresh = (next.picks ?? []).filter(k => k.overall > S.seen && k.passed !== 'full');
  S.seen = last;
  if (!fresh.length) return;
  // Came back to the tab after several picks: only the latest gets the full show.
  for (const k of fresh.slice(0, -1)) toast(k.passed ? `${teamName(k.team_id)} pass` : `#${k.overall} ${teamName(k.team_id)}: ${k.tag}`);
  const k = fresh.at(-1);
  if (k.passed) toast(`${teamName(k.team_id)} pass on pick ${k.overall}`);
  else { S.reveals.push(k); showNextReveal(); }
  const mine = next.on_clock && next.me.teams.includes(next.on_clock.team_id) && !next.me.commissioner;
  if (mine && !S.wasMine) chime();
  S.wasMine = Boolean(mine);
}

function toast(text) {
  const el = document.createElement('div');
  el.className = 'draft-toast';
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), 4200);
}

function showNextReveal() {
  if (S.revealing || !S.reveals.length) return;
  const k = S.reveals.shift(), d = S.data.draft, t = team(k.team_id), st = k.stats;
  S.revealing = true;
  const line = st?.gp ? [[st.ppg, 'PPG'], [st.rpg, 'RPG'], [st.apg, 'APG'], [st.gp, 'GP']]
    : st?.past ? [[st.past.ppg, 'PPG'], [st.past.rpg, 'RPG'], [st.past.apg, 'APG'], [st.past.gp, 'GP · past']] : [];
  const el = document.createElement('div');
  el.className = 'draft-reveal';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', `Pick ${k.overall}: ${t?.name} select ${k.tag}`);
  el.innerHTML = `<div class="reveal-beams" aria-hidden="true"></div>
    <div class="reveal-body">
      <p class="reveal-kicker">Round ${k.round} · Pick ${k.pick}</p>
      <p class="reveal-with">With the <strong>${ordinal(k.overall)}</strong> pick in the ${esc(d.name)}</p>
      <div class="reveal-team">${teamLogo(t, 'lg')}<span>${esc(t?.name ?? '')}</span></div>
      <p class="reveal-select">select</p>
      <div class="reveal-player">${photo(k, 'reveal-photo')}<h2>${esc(k.tag)}</h2></div>
      <p class="reveal-from">${k.positions?.length ? `${esc(k.positions.join(' / '))} · ` : ''}${fromLabel(k)}${k.auto ? ` · ${k.auto === 'queue' ? 'auto-pick from their wish list' : 'auto-pick: best available'}` : ''}</p>
      ${line.length ? `<ul class="reveal-stats">${line.map(([v, l]) => `<li><b>${v}</b><span>${l}</span></li>`).join('')}</ul>` : ''}
      <button type="button" class="btn-ghost btn-small reveal-close">Continue</button>
    </div>`;
  el.style.setProperty('--h', hueOf(t?.name ?? ''));
  document.body.append(el);
  sting();
  const close = () => {
    if (!el.isConnected) return;
    el.classList.add('leaving');
    document.removeEventListener('keydown', onKey);
    setTimeout(() => { el.remove(); S.revealing = false; showNextReveal(); }, 350);
  };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  el.onclick = close;
  setTimeout(close, 8500);
}

// ---------- sound (made on the spot, no audio files) ----------

let audio = null;
function audioCtx() {
  if (S.muted) return null;
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
    return audio.state === 'running' ? audio : null;
  } catch { return null; }
}
function tone(ctx, { type = 'sine', from, to = from, start, length, peak = 0.08 }) {
  const osc = ctx.createOscillator(), gain = ctx.createGain(), t = ctx.currentTime + start;
  osc.type = type;
  osc.frequency.setValueAtTime(from, t);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(to, t + length);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(peak, t + Math.min(0.08, length / 3));
  gain.gain.exponentialRampToValueAtTime(0.0001, t + length);
  osc.connect(gain).connect(ctx.destination);
  osc.start(t);
  osc.stop(t + length + 0.05);
}
// The pick reveal: a rising swell under the build-up, then a chord when the name lands.
function sting() {
  const ctx = audioCtx();
  if (!ctx) return;
  tone(ctx, { type: 'sawtooth', from: 55, to: 220, start: 0, length: 2.5, peak: 0.05 });
  tone(ctx, { type: 'triangle', from: 110, to: 440, start: 0.4, length: 2.1, peak: 0.04 });
  for (const f of [130.8, 261.6, 329.6, 392, 523.3]) tone(ctx, { type: 'triangle', from: f, start: 2.5, length: 2.2, peak: 0.09 });
  tone(ctx, { type: 'square', from: 65.4, start: 2.5, length: 0.5, peak: 0.06 });
}
// Your team is on the clock.
function chime() {
  const ctx = audioCtx();
  if (!ctx) return;
  tone(ctx, { from: 660, start: 0, length: 0.25 });
  tone(ctx, { from: 880, start: 0.2, length: 0.5 });
}

// ---------- the clock ----------

function clockLeft() {
  const d = S.data?.draft;
  if (!d) return null;
  if (d.status === 'paused') return d.clock_left_ms ?? 0;
  if (d.status === 'live' && d.clock_ends_at) return Math.max(0, Date.parse(d.clock_ends_at) - now());
  return null;
}

function tick() {
  if (!alive()) return stop();
  const d = S.data?.draft;
  if (!d) return;
  const clock = $('[data-clock]', S.el);
  if (clock) {
    const left = clockLeft() ?? 0, s = Math.ceil(left / 1000);
    clock.textContent = `${Math.floor(s / 60)}:${pad(s % 60)}`;
    const stage = clock.closest('.draft-stage');
    stage.classList.toggle('warn', d.status === 'live' && s <= 30 && s > 10);
    stage.classList.toggle('danger', d.status === 'live' && s <= 10);
    $('.clock-bar i', stage)?.style.setProperty('--p', `${Math.min(100, (left / (d.pick_seconds * 1000)) * 100)}%`);
  }
  const count = $('[data-countdown]', S.el);
  if (count && d.starts_at) {
    const left = Math.max(0, Date.parse(d.starts_at) - now()), s = Math.floor(left / 1000);
    const parts = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60, s % 60];
    $$('b', count).forEach((b, i) => { const v = pad(parts[i]); if (b.textContent !== v) b.textContent = v; });
    count.classList.toggle('zero', left === 0);
  }
}

// ---------- drawing ----------

function render() {
  const { data } = S;
  const hadFocus = document.activeElement?.id === 'dpSearch', caret = hadFocus ? document.activeElement.selectionStart : 0;
  if (!data.draft) {
    S.el.innerHTML = `<div class="panel"><h2>Draft</h2><p>No draft has been announced yet.</p>
      ${store.data.me.admin ? '<p>Set one up in the <a href="#desk">Commissioner\'s Desk</a>.</p>' : ''}</div>`;
    return;
  }
  const d = data.draft;
  S.el.dataset.status = d.status;
  // Keep the header chip in step when the draft goes live or ends while the page is open.
  const chip = document.querySelector('.draft-chip');
  if (store.data.draft && store.data.draft.status !== d.status) {
    store.data.draft.status = d.status;
    if (chip && ['live', 'paused'].includes(d.status)) { chip.classList.add('live'); chip.lastChild.textContent = 'Draft live now'; }
    else if (chip && d.status === 'complete') chip.remove();
  }
  S.el.innerHTML = [hero(), controls(), `<p class="msg ${S.msgKind}" id="draftMsg" role="status">${esc(S.msg)}</p>`, tickerBar(), upNext(), myCard(), protectCards(),
    `<div class="draft-cols"><section class="draft-pool" aria-labelledby="poolHeading">${poolShell()}</section><aside class="draft-side">${wishList()}${needs()}</aside></div>`,
    board(), keepers()].join('');
  drawPool();
  for (const el of $$('[data-hue]', S.el)) el.style.setProperty('--h', el.dataset.hue);
  if (hadFocus) { const input = $('#dpSearch', S.el); input?.focus(); input?.setSelectionRange(caret, caret); }
  tick();
}

const mute = () => `<button type="button" class="btn-ghost btn-small draft-mute" data-mute aria-pressed="${S.muted}" title="Sound for pick reveals">${S.muted ? '🔇 Sound off' : '🔊 Sound on'}</button>`;

function hero() {
  const { draft: d, on_clock: turn, me, picks, pool } = S.data;
  const made = picks.filter(k => k.player_id).length;
  if (turn) {
    const t = team(turn.team_id), mine = me.teams.includes(turn.team_id) && !me.commissioner;
    return `<section class="draft-stage${mine ? ' mine' : ''}${d.status === 'paused' ? ' paused' : ''}" ${hue(turn.team_id)} aria-live="polite">
      <div class="stage-top"><p class="eyebrow"><span class="live-dot" aria-hidden="true"></span>${d.status === 'paused' ? 'Paused' : 'Live'} · ${esc(d.name)}</p>${mute()}</div>
      <div class="stage-main">
        <div class="stage-team">${teamLogo(t, 'lg')}
          <div><p class="stage-label">${mine ? 'You are on the clock' : 'On the clock'}</p><h2>${esc(t?.name ?? '')}</h2>
          <p class="stage-pick">Round ${turn.round} · Pick ${turn.pick} · <strong>#${turn.overall} overall</strong></p></div>
        </div>
        <div class="stage-clock"><span data-clock aria-label="Time left">0:00</span><div class="clock-bar" aria-hidden="true"><i></i></div>
          <p class="muted small">${d.status === 'paused' ? 'The clock is stopped' : 'If it runs out: wish list, then best available'}</p></div>
      </div>
    </section>`;
  }
  if (d.status === 'complete') {
    return `<section class="draft-stage done"><div class="stage-top"><p class="eyebrow">${esc(d.name)}</p></div>
      <div class="stage-main"><div><p class="stage-label">That's a wrap</p><h2>Draft complete</h2>
      <p class="stage-pick">${made} player${made === 1 ? '' : 's'} drafted${d.completed_at ? ` · ${esc(new Date(d.completed_at).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }))}` : ''}</p></div></div></section>`;
  }
  // Before the draft: the countdown.
  const late = d.starts_at && Date.parse(d.starts_at) <= now();
  return `<section class="draft-stage before"><div class="stage-top"><p class="eyebrow">${d.status === 'setup' ? 'Not announced yet · only commissioners see this' : 'Soul Runner Premier League'}</p>${mute()}</div>
    <h2 class="draft-title">${esc(d.name)}</h2>
    ${d.starts_at ? `<div class="countdown" data-countdown role="timer" aria-label="Time until the draft">
        ${['Days', 'Hours', 'Minutes', 'Seconds'].map(l => `<div><b>00</b><span>${l}</span></div>`).join('')}</div>
      <p class="draft-when">${late ? (pool.length ? 'Starting any moment…' : 'Waiting for players in the pool. The draft starts as soon as there is someone to pick.') : esc(dateTime(d.starts_at))}</p>`
    : '<p class="draft-when">Date to be announced</p>'}
    <p class="draft-facts"><span><b>${d.order.length}</b> teams</span><span><b>${pool.length}</b> in the pool</span><span><b>${d.pick_seconds >= 60 ? `${Math.round(d.pick_seconds / 6) / 10} min` : `${d.pick_seconds} sec`}</b> per pick</span>
      ${d.declare_by ? `<span>Opt out by <b>${esc(new Date(d.declare_by).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</b></span>` : ''}</p>
  </section>`;
}

// Commissioner buttons for running the draft. Setting it up is in the Commissioner's Desk.
function controls() {
  const { draft: d, me } = S.data;
  if (!me.commissioner) return '';
  const b = (action, label, cls = 'btn-ghost') => `<button type="button" class="${cls} btn-small" data-control="${action}">${label}</button>`;
  const set = {
    setup: [b('open', 'Announce the draft', ''), b('start', 'Start now')],
    open: [b('start', 'Start now', ''), b('hide', 'Hide again')],
    live: [b('pause', 'Pause'), b('addtime', '+30 seconds'), b('undo', 'Undo last pick'), b('end', 'End draft', 'btn-danger')],
    paused: [b('resume', 'Resume', ''), b('addtime', '+30 seconds'), b('undo', 'Undo last pick'), b('end', 'End draft', 'btn-danger')],
    complete: [b('undo', 'Undo last pick')],
  }[d.status];
  return `<div class="draft-controls" role="group" aria-label="Commissioner controls"><strong>Commissioner</strong>${set.join('')}
    <a class="small" href="#desk">Draft settings</a>${['live', 'paused'].includes(d.status) ? '<span class="muted small">You can pick for the team on the clock.</span>' : ''}</div>`;
}

function tickerBar() {
  const picks = S.data.picks.filter(k => k.player_id).slice(-14).reverse();
  if (!picks.length) return '';
  const items = picks.map(k => `<span class="tick" ${hue(k.team_id)}><b>#${k.overall}</b> ${esc(teamName(k.team_id))} <em>${esc(k.tag)}</em></span>`).join('');
  // The list twice, so the scroll loops without a gap.
  return `<div class="draft-ticker" aria-label="Latest picks"><div class="ticker-label">Latest picks</div><div class="ticker-track"><div class="ticker-run">${items}${picks.length > 3 ? items : ''}</div></div></div>`;
}

function upNext() {
  const { draft: d, upcoming } = S.data;
  if (d.status === 'complete' || !upcoming.length) return '';
  return `<div class="draft-next"><span class="next-label">${['live', 'paused'].includes(d.status) ? 'Up next' : 'Draft order'}</span>
    <ol>${upcoming.map(u => `<li ${hue(u.team_id)}><span class="next-n">${u.overall}</span>${teamLogo(team(u.team_id), 'sm')}<span>${esc(teamName(u.team_id))}</span></li>`).join('')}</ol>
    <span class="muted small">Same order every round</span></div>`;
}

// What the person looking can do about their own place in the draft.
function myCard() {
  const { draft: d, me } = S.data, boot = store.data.me;
  if (d.status === 'complete') return '';
  const open = d.entries_open;
  const btn = (inPool, label, cls = '') => (open ? `<button type="button" class="${cls} btn-small" data-entry="${inPool ? 1 : 0}">${label}</button>` : '<span class="muted small">The deadline has passed. Ask a commissioner to change it.</span>');
  let body = '';
  if (!me.logged_in) {
    body = boot.discord_login ? '<strong>Every player without a team is in the draft pool.</strong> <a class="promo-link btn-small" href="/api/auth/discord">Log in with Discord</a> <span class="muted small">to see where you stand, or to take your name out.</span>' : '';
  } else if (!me.player_id) {
    body = `<strong>Every player without a team is in the draft pool.</strong> <a href="${boot.suggest_id ? `#player/${boot.suggest_id}` : '#claim'}">Claim your player profile</a> to see where you stand.`;
  } else if (me.status === 'none') body = `<strong>You took your name out of the draft.</strong> Owners cannot pick you. ${btn(true, 'Put me back in')}`;
  else if (me.status === 'declared') body = `<strong>You are in the draft pool.</strong> Owners can pick you. ${btn(false, 'Take my name out', 'btn-ghost')}`;
  else if (me.status === 'bench') body = `<strong>You are in the draft pool.</strong> ${esc(teamName(me.feeder_team_id))} did not protect you, so a Premier team can draft you. ${btn(false, 'Opt out', 'btn-ghost')}`;
  else if (me.status === 'optout') body = `<strong>You opted out of the draft.</strong> You stay with ${esc(teamName(me.feeder_team_id))}. ${btn(true, 'Opt back in', 'btn-ghost')}`;
  else if (me.status === 'protected') body = `<strong>You are protected by ${esc(teamName(me.feeder_team_id))}.</strong> You cannot be drafted.`;
  else if (me.status === 'drafted') {
    const k = S.data.picks.find(x => x.player_id === me.player_id);
    body = `<strong>You were drafted by ${esc(teamName(k?.team_id))}</strong> with pick #${k?.overall}. Congratulations!`;
  }
  return body ? `<div class="draft-me">${body}</div>` : '';
}

// A G-League owner chooses the five players nobody can draft.
function protectCards() {
  const { draft: d, me, gleague } = S.data;
  if (d.status === 'complete' || !me.feeder_teams.length) return '';
  const locked = !d.entries_open && !me.commissioner;
  const cards = gleague.filter(g => me.feeder_teams.includes(g.team_id)).map(g => `<form class="draft-protect" data-protect="${g.team_id}">
    <h3>${esc(teamName(g.team_id))}: protected players</h3>
    <p class="muted small">${g.chosen ? 'Your list is saved.' : 'Until you choose, your five starters are protected.'} Tick up to five. Everyone else on the roster can be drafted, unless they opt out.</p>
    <div class="protect-list">${g.roster.map(p => `<label class="${p.premier ? 'off' : ''}"><input type="checkbox" name="p" value="${p.player_id}" ${p.protected ? 'checked' : ''} ${locked ? 'disabled' : ''}>
      <span class="pos">${esc(p.slot)}</span> ${esc(p.tag)}${p.optout ? ' <em class="muted">opted out</em>' : ''}${p.premier ? ' <em class="muted">on a Premier roster</em>' : ''}</label>`).join('') || '<p class="muted">Nobody is on this roster.</p>'}</div>
    ${locked ? '<p class="muted small">The deadline has passed. Ask a commissioner to change it.</p>' : '<button class="btn-small">Save protected players</button> <span class="muted small" data-protect-count></span>'}
  </form>`).join('');
  return me.commissioner ? `<details class="draft-fold"><summary>G-League protected players (commissioner)</summary>${cards}</details>` : cards;
}

function poolShell() {
  const { pool } = S.data;
  const chip = (key, label) => `<button type="button" class="chip-btn${S.filter === key ? ' on' : ''}" data-filter="${key}" aria-pressed="${S.filter === key}">${label}</button>`;
  return `<div class="pool-head"><h3 id="poolHeading">Prospects <span class="muted">${pool.length}</span></h3>
      <div class="pool-tools">
        <input id="dpSearch" type="search" placeholder="Search players" autocomplete="off" value="${esc(S.search)}" aria-label="Search players">
        <div class="chip-row" role="group" aria-label="Show">${chip('all', 'All')}${chip('fa', 'Free agents')}${chip('gl', 'G-League')}</div>
        <label class="pool-sort">Sort <select id="dpSort">${[['rank', 'Best available'], ['ppg', 'Points'], ['rpg', 'Rebounds'], ['apg', 'Assists'], ['name', 'Name']]
    .map(([v, l]) => `<option value="${v}"${S.sort === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      </div></div>
    <div id="poolBody"></div>`;
}

const queueTeams = () => Object.keys(S.data.me.queues).map(Number);
const activeQueueTeam = () => {
  const ids = queueTeams();
  if (!ids.includes(S.queueTeam)) S.queueTeam = ids[0] ?? null;
  return S.queueTeam;
};
const canPick = () => {
  const { draft: d, on_clock: turn, me } = S.data;
  return d.status === 'live' && turn && me.teams.includes(turn.team_id);
};

function drawPool() {
  const box = $('#poolBody', S.el);
  if (!box) return;
  const { pool, draft: d } = S.data;
  const q = S.search.trim().toLowerCase();
  let list = pool.map((p, i) => ({ ...p, rank: i + 1 }))
    .filter(p => (S.filter === 'all' || (S.filter === 'fa') === !p.from_team_id) && (!q || p.tag.toLowerCase().includes(q)));
  if (S.sort === 'name') list.sort((a, b) => a.tag.localeCompare(b.tag));
  else if (S.sort !== 'rank') list.sort((a, b) => b.stats[S.sort] - a.stats[S.sort] || a.rank - b.rank);
  const picking = canPick(), qTeam = activeQueueTeam(), queue = qTeam ? S.data.me.queues[qTeam] : [];
  if (!pool.length) {
    box.innerHTML = `<p class="muted pool-empty">${d.status === 'complete' ? 'Nobody is left in the pool.' : 'Nobody is in the pool yet. Every player without a team is added automatically.'}</p>`;
    return;
  }
  box.innerHTML = `<div class="table-wrap"><table class="data-table pool-table">
    <thead><tr><th class="num">#</th><th>Player</th><th class="num">GP</th><th class="num">PPG</th><th class="num">RPG</th><th class="num">APG</th><th class="num hide-sm">FG%</th><th class="num hide-sm">3P%</th><th></th></tr></thead>
    <tbody>${list.map(p => `<tr>
      <td class="num muted">${p.rank}</td>
      <td><button type="button" class="pool-player" data-player="${p.player_id}">${photo(p)}<span><strong>${esc(p.tag)}</strong><small>${posBadges(p)}${fromLabel(p)}${p.archetype ? ` · ${esc(p.archetype)}` : ''}</small></span></button></td>
      <td class="num">${p.stats.gp || (p.stats.past ? `<span class="muted" title="Past seasons">${p.stats.past.gp}*</span>` : '—')}</td>
      <td class="num"><b>${p.stats.gp ? p.stats.ppg : p.stats.past ? `<span class="muted">${p.stats.past.ppg}</span>` : '—'}</b></td>
      <td class="num">${p.stats.gp ? p.stats.rpg : p.stats.past ? `<span class="muted">${p.stats.past.rpg}</span>` : '—'}</td>
      <td class="num">${p.stats.gp ? p.stats.apg : p.stats.past ? `<span class="muted">${p.stats.past.apg}</span>` : '—'}</td>
      <td class="num hide-sm">${pct(p.stats.fg)}</td><td class="num hide-sm">${pct(p.stats.tp)}</td>
      <td class="pool-actions">${qTeam ? `<button type="button" class="star${queue.includes(p.player_id) ? ' on' : ''}" data-star="${p.player_id}" aria-pressed="${queue.includes(p.player_id)}" title="${queue.includes(p.player_id) ? 'Remove from wish list' : 'Add to wish list'}">★</button>` : ''}
        ${picking ? `<button type="button" class="btn-small${S.armed === p.player_id ? ' armed' : ''}" data-draft="${p.player_id}">${S.armed === p.player_id ? 'Confirm pick' : 'Draft'}</button>` : ''}</td>
    </tr>`).join('') || '<tr><td colspan="9" class="muted">No player matches.</td></tr>'}</tbody></table></div>
    ${pool.some(p => !p.stats.gp && p.stats.past) ? '<p class="muted small">* Grey numbers are from past seasons: no games this season yet.</p>' : ''}`;
}

// A Premier owner's private wish list.
function wishList() {
  const { me, pool, draft: d } = S.data;
  const teamId = activeQueueTeam();
  if (!teamId || d.status === 'complete') return '';
  const ids = me.queues[teamId], byId = new Map(pool.map(p => [p.player_id, p]));
  const teams = queueTeams();
  return `<section class="side-card" aria-labelledby="wishHeading"><h3 id="wishHeading">My wish list</h3>
    ${teams.length > 1 ? `<label class="pool-sort">Team <select id="dpQueueTeam">${teams.map(id => `<option value="${id}"${id === teamId ? ' selected' : ''}>${esc(teamName(id))}</option>`).join('')}</select></label>` : `<p class="muted small">${esc(teamName(teamId))} · only the owner and captain see this</p>`}
    ${ids.length ? `<ol class="wish">${ids.map((id, i) => `<li><span class="wish-n">${i + 1}</span><button type="button" class="link-btn" data-player="${id}">${esc(byId.get(id)?.tag ?? '')}</button>
      <span class="wish-tools"><button type="button" class="mini" data-wish-up="${id}" ${i ? '' : 'disabled'} aria-label="Move up">↑</button><button type="button" class="mini" data-wish-down="${id}" ${i < ids.length - 1 ? '' : 'disabled'} aria-label="Move down">↓</button><button type="button" class="mini" data-star="${id}" aria-label="Remove">✕</button></span></li>`).join('')}</ol>`
    : '<p class="muted">Empty. Press ★ next to a player to add them.</p>'}
    <p class="muted small">If your clock runs out, the top name still available is picked for you. With an empty list you get the best player available.</p>
  </section>`;
}

function needs() {
  const { draft: d, needs: open, on_clock: turn, picks } = S.data;
  return `<section class="side-card" aria-labelledby="needsHeading"><h3 id="needsHeading">Open roster spots</h3>
    <ul class="needs">${d.order.map(id => `<li class="${turn?.team_id === id ? 'on' : ''}${open[id] ? '' : ' full'}"><a href="#team/${id}">${esc(teamName(id))}</a>
      <span class="pips" aria-label="${open[id]} open">${'<i></i>'.repeat(open[id])}${open[id] ? '' : 'Full'}</span>
      <span class="muted small">${picks.filter(k => k.team_id === id && k.player_id).length} picked</span></li>`).join('')}</ul></section>`;
}

// The big board: one column per team, one row per round.
function board() {
  const { draft: d, picks, on_clock: turn, needs: open } = S.data;
  if (!d.order.length) return '';
  const made = id => picks.filter(k => k.team_id === id).length;
  const lastRound = Math.max(1, turn?.round ?? 0, ...picks.map(k => k.round));
  const rounds = Math.min(d.rounds, Math.max(lastRound, ...d.order.map(id => made(id) + (d.status === 'complete' ? 0 : open[id]))));
  const at = new Map(picks.map(k => [k.overall, k])), T = d.order.length;
  const cell = (r, i) => {
    const n = (r - 1) * T + i + 1, k = at.get(n);
    if (k?.player_id) return `<td class="taken" ${hue(k.team_id)}><button type="button" class="board-pick" data-pick="${n}"><small>#${n}${k.auto ? ' · auto' : ''}</small><strong>${esc(k.tag)}</strong><em>${k.from_team_id ? esc(teamName(k.from_team_id)) : 'Free agent'}</em></button></td>`;
    if (k) return `<td class="skipped"><small>#${n}</small><span>${k.passed === 'full' ? 'Roster full' : 'Pass'}</span></td>`;
    if (turn?.overall === n) return `<td class="now"><small>#${n}</small><span>On the clock</span></td>`;
    return `<td class="empty"><small>#${n}</small></td>`;
  };
  return `<section class="draft-board" aria-labelledby="boardHeading"><h3 id="boardHeading">Draft board</h3>
    <div class="table-wrap"><table class="board"><thead><tr><th scope="col">Rd</th>${d.order.map(id => `<th scope="col" ${hue(id)}>${teamLogo(team(id), 'sm')}<span>${esc(teamName(id))}</span></th>`).join('')}</tr></thead>
    <tbody>${Array.from({ length: rounds }, (_, r) => `<tr><th scope="row">${r + 1}</th>${d.order.map((_id, i) => cell(r + 1, i)).join('')}</tr>`).join('')}</tbody></table></div></section>`;
}

// Every G-League roster: who is protected and who can be drafted.
function keepers() {
  const { gleague, picks } = S.data;
  const gone = new Set(picks.map(k => k.player_id));
  if (!gleague.some(g => g.roster.length)) return '';
  return `<details class="draft-fold"><summary>G-League rosters: who is protected</summary><div class="keeper-grid">${gleague.filter(g => g.roster.length).map(g => `<div class="side-card">
    <h4>${esc(teamName(g.team_id))}</h4>
    <ul class="keepers">${g.roster.filter(p => !gone.has(p.player_id)).map(p => `<li class="${p.protected ? 'kept' : ''}"><span class="pos">${esc(p.slot)}</span> ${esc(p.tag)}
      <em>${p.premier ? 'Premier roster' : p.protected ? 'Protected' : p.optout ? 'Opted out' : 'In the pool'}</em></li>`).join('')}</ul></div>`).join('')}</div></details>`;
}

// ---------- the player card ----------

function playerCard(p, pick = null) {
  const s = p.stats ?? {}, dialog = $('#dialog');
  const tile = (v, l) => `<li><b>${v ?? '—'}</b><span>${l}</span></li>`;
  const inPool = !pick && S.data.pool.some(x => x.player_id === p.player_id);
  const qTeam = activeQueueTeam(), queued = qTeam && S.data.me.queues[qTeam].includes(p.player_id);
  dialog.innerHTML = `<div class="dialog-heading"><h2 id="dialogTitle">${esc(p.tag)}</h2><button type="button" class="btn-ghost" data-close>Close</button></div>
    <div class="card-top">${photo(p, 'card-photo')}<div>
      <p class="eyebrow">${pick ? `Pick #${pick.overall} · ${esc(teamName(pick.team_id))}` : fromLabel(p)}</p>
      ${p.positions?.length ? `<p class="card-pos">${posBadges(p)}</p>` : ''}
      ${p.archetype ? `<p class="card-arch">${esc(p.archetype)}</p>` : ''}
      ${s.gp ? `<p class="muted">${s.gp} game${s.gp === 1 ? '' : 's'} this season</p>` : '<p class="muted">No games this season yet.</p>'}
      <p><a href="#player/${p.player_id}" data-close>Full profile, game log and scouting report →</a></p></div></div>
    ${s.gp ? `<ul class="card-stats">${tile(s.ppg, 'PPG')}${tile(s.rpg, 'RPG')}${tile(s.apg, 'APG')}${tile(s.spg, 'SPG')}${tile(s.bpg, 'BPG')}${tile(pct(s.fg), 'FG%')}${tile(pct(s.tp), '3P%')}</ul>` : ''}
    ${s.past ? `<p class="muted">Past seasons: ${s.past.ppg} PPG · ${s.past.rpg} RPG · ${s.past.apg} APG in ${s.past.gp} games</p>` : ''}
    ${inPool ? `<div class="form-actions">
      ${canPick() ? `<button type="button" data-card-draft="${p.player_id}">Draft ${esc(p.tag)}</button>` : ''}
      ${qTeam ? `<button type="button" class="btn-ghost" data-card-star="${p.player_id}">${queued ? 'Remove from wish list' : '★ Add to wish list'}</button>` : ''}
      ${S.data.me.commissioner ? `<button type="button" class="btn-danger" data-card-remove="${p.player_id}">Take out of the pool</button>` : ''}
    </div>` : ''}
    <p class="msg" id="cardMsg" role="status"></p>`;
  if (!dialog.open) dialog.showModal();
  dialog.onchange = null;
  dialog.onclick = async e => {
    const t = e.target.closest('[data-card-draft], [data-card-star], [data-card-remove]');
    if (!t) return;
    try {
      if (t.dataset.cardDraft) {
        if (!t.classList.contains('armed')) { t.classList.add('armed'); t.textContent = `Confirm: draft ${p.tag}`; return; }
        await makePick(p.player_id);
      } else if (t.dataset.cardStar) await toggleStar(p.player_id);
      else await act(() => api('/api/draft/entry', { method: 'POST', body: { in: false, player_id: p.player_id } }), `${p.tag} was taken out of the pool.`);
      dialog.close();
    } catch (err) {
      setMsg($('#cardMsg'), err.message, 'error');
    }
  };
}

// ---------- actions ----------

function say(text, kind = '') {
  S.msg = text;
  S.msgKind = kind;
  const el = $('#draftMsg', S.el);
  if (el) setMsg(el, text, kind);
}

// Runs a change, then redraws from the server. Errors are shown above the page.
async function act(fn, done = '') {
  try {
    await fn();
    S.msg = done;
    S.msgKind = done ? 'ok' : '';
    await fetchState(true);
    return true;
  } catch (err) {
    say(err.message, 'error');
    await fetchState(true).catch(() => {});
    throw err;
  }
}

async function makePick(playerId) {
  S.armed = null;
  const turn = S.data.on_clock;
  await act(() => api('/api/draft/pick', { method: 'POST', body: { player_id: playerId, team_id: turn?.team_id } }));
}

async function saveQueue(teamId, ids) {
  S.data.me.queues[teamId] = ids; // shown at once; the server's answer follows
  await act(() => api(`/api/draft/queue/${teamId}`, { method: 'PUT', body: { player_ids: ids } }));
}

async function toggleStar(playerId) {
  const teamId = activeQueueTeam();
  if (!teamId) return;
  const ids = S.data.me.queues[teamId];
  await saveQueue(teamId, ids.includes(playerId) ? ids.filter(id => id !== playerId) : [...ids, playerId]);
}

const CONFIRM = {
  start: 'Start the draft now? The first team goes on the clock right away.',
  end: 'End the draft now? Teams keep the players they have picked.',
  undo: 'Take back the last pick? The player goes back and that team is on the clock again.',
};

async function onClick(e) {
  audioCtx(); // a click is what lets the browser play sound later
  const t = e.target.closest('button, a, [data-player]');
  if (!t || !S.data?.draft) return;
  const ds = t.dataset;
  try {
    if (ds.mute !== undefined) {
      S.muted = !S.muted;
      localStorage.setItem('draftMuted', S.muted ? '1' : '0');
      render();
      if (!S.muted) chime();
    } else if (ds.control) {
      if (CONFIRM[ds.control] && !confirm(CONFIRM[ds.control])) return;
      await act(() => api(`/api/admin/draft/${ds.control}`, { method: 'POST' }));
      if (['open', 'hide', 'start', 'end'].includes(ds.control)) store.refresh?.();
    } else if (ds.entry !== undefined) {
      await act(() => api('/api/draft/entry', { method: 'POST', body: { in: ds.entry === '1' } }));
    } else if (ds.filter) {
      S.filter = ds.filter;
      $$('[data-filter]', S.el).forEach(b => { b.classList.toggle('on', b.dataset.filter === S.filter); b.setAttribute('aria-pressed', b.dataset.filter === S.filter); });
      drawPool();
    } else if (ds.draft) {
      const id = Number(ds.draft);
      if (S.armed !== id) {
        S.armed = id;
        drawPool();
        setTimeout(() => { if (S.armed === id) { S.armed = null; drawPool(); } }, 5000);
      } else await makePick(id);
    } else if (ds.star) {
      await toggleStar(Number(ds.star));
    } else if (ds.wishUp || ds.wishDown) {
      const teamId = activeQueueTeam(), ids = [...S.data.me.queues[teamId]], id = Number(ds.wishUp || ds.wishDown);
      const i = ids.indexOf(id), j = ds.wishUp ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= ids.length) return;
      [ids[i], ids[j]] = [ids[j], ids[i]];
      await saveQueue(teamId, ids);
    } else if (ds.player) {
      const p = S.data.pool.find(x => x.player_id === Number(ds.player));
      if (p) playerCard(p);
    } else if (ds.pick) {
      const k = S.data.picks.find(x => x.overall === Number(ds.pick));
      if (k) playerCard(k, k);
    }
  } catch { /* act() already showed the message */ }
}

function onChange(e) {
  const t = e.target;
  if (t.id === 'dpSort') { S.sort = t.value; drawPool(); return; }
  if (t.id === 'dpQueueTeam') { S.queueTeam = Number(t.value); render(); return; }
  const form = t.closest('[data-protect]');
  if (form) {
    const n = $$('input:checked', form).length;
    const note = $('[data-protect-count]', form);
    if (note) note.textContent = `${n} of 5 ticked${n > 5 ? ': untick some' : ''}`;
  }
}

document.addEventListener('submit', async e => {
  const form = e.target.closest?.('[data-protect]');
  if (!form || !alive()) return;
  e.preventDefault();
  const ids = $$('input:checked', form).map(i => Number(i.value));
  await act(() => api(`/api/draft/protected/${form.dataset.protect}`, { method: 'PUT', body: { player_ids: ids } }), 'Protected players saved.').catch(() => {});
});

// ---------- the Commissioner's Desk section ----------
// Setting a draft up: its name, time, deadline, clock and order, and adding players to the pool.

const GRIP = '<button type="button" class="grip" data-grip aria-label="Drag to move" title="Drag to move">⠿</button>';
const ORDER_TOOLS = '<span class="wish-tools"><button type="button" class="mini" data-order="up" aria-label="Move up">↑</button><button type="button" class="mini" data-order="down" aria-label="Move down">↓</button><button type="button" class="mini order-out" data-order="out" title="This team will not pick in the draft">Remove</button></span>';

export async function draftDesk(box) {
  if (!box) return;
  const draw = async (note = '', kind = 'ok') => {
    const s = await api('/api/draft');
    const d = s.draft;
    if (!d) {
      box.innerHTML = `<h3>Draft</h3><p class="muted">No draft is set up. Creating one does not announce it: only commissioners see it until you press Announce.</p>
        <button type="button" data-desk-draft="create">Set up a draft</button><p class="msg ${kind}" role="status">${esc(note)}</p>`;
      return;
    }
    const editable = ['setup', 'open'].includes(d.status);
    const out = store.data.teams.filter(t => t.league_id === 'premier' && !d.order.includes(t.id));
    const teamless = store.data.players.filter(p => !store.data.roster.some(r => r.player_id === p.id) && !s.pool.some(x => x.player_id === p.id));
    box.innerHTML = `<h3>Draft</h3>
      <p class="muted">Status: <strong>${{ setup: 'Being set up (hidden)', open: 'Announced', live: 'Live', paused: 'Paused', complete: 'Complete' }[d.status]}</strong> · ${s.pool.length} in the pool · ${s.picks.filter(k => k.player_id).length} picked.
        Run it from the <a href="#draft">Draft page</a>: announce, start, pause, undo.</p>
      ${d.status === 'complete' ? '<p><button type="button" data-desk-draft="create">Set up a new draft</button></p>' : `<form id="draftForm" class="stack">
        <label>Name<input name="name" maxlength="80" value="${esc(d.name)}"></label>
        <label>Draft starts (your time zone). It goes live by itself at this time.<input name="starts_at" type="datetime-local" value="${toLocalInput(d.starts_at)}"></label>
        <label>Deadline for players to take their name out (blank: until the draft starts)<input name="declare_by" type="datetime-local" value="${toLocalInput(d.declare_by)}"></label>
        <label>Seconds per pick<input name="pick_seconds" type="number" min="15" max="3600" value="${d.pick_seconds}"></label>
        <label>Rounds (a team stops when its roster is full)<input name="rounds" type="number" min="1" max="9" value="${d.rounds}" ${editable ? '' : 'disabled'}></label>
        <div><strong>Draft order</strong> <span class="muted small">The same order every round.${editable ? ' Drag a team by its handle to move it. Changes save by themselves.' : ''}</span>
          <ol class="order-edit" id="orderEdit">${d.order.map((id, i) => `<li data-id="${id}">${editable ? GRIP : ''}<span class="wish-n">${i + 1}</span><span>${esc(teamName(id))}</span>
            ${editable ? ORDER_TOOLS : ''}</li>`).join('')}</ol>
          <p class="msg" id="orderMsg" role="status"></p>
          ${editable ? `<div class="toolbar"><button type="button" class="btn-ghost btn-small" data-order="shuffle">Shuffle the order</button>
            ${out.length ? `<label>Add a team back <select id="orderAdd"><option value="">Choose</option>${out.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></label>` : ''}</div>` : '<p class="muted small">The order is locked once the draft has started.</p>'}
        </div>
        <button>Save draft settings</button>
      </form>`}
      <div class="toolbar draft-desk-pool"><label>Put a player who was taken out back in the pool <select id="poolAdd"><option value="">Choose a player</option>${teamless.map(p => `<option value="${p.id}">${esc(p.tag)}</option>`).join('')}</select></label>
        <button type="button" class="btn-ghost btn-small" data-desk-draft="pool">Add to the pool</button></div>
      <p><button type="button" class="btn-danger btn-small" data-desk-draft="delete">Delete this draft</button> <span class="muted small">Rosters stay as they are.</span></p>
      <p class="msg ${kind}" role="status">${esc(note)}</p>`;
  };
  const order = () => $$('#orderEdit li', box).map(li => Number(li.dataset.id));
  const redraw = ids => {
    const list = $('#orderEdit', box);
    const names = new Map($$('li', list).map(li => [Number(li.dataset.id), li]));
    list.replaceChildren(...ids.map((id, i) => {
      const li = names.get(id) ?? Object.assign(document.createElement('li'), { innerHTML: `${GRIP}<span class="wish-n"></span><span>${esc(teamName(id))}</span>${ORDER_TOOLS}` });
      li.dataset.id = id;
      $('.wish-n', li).textContent = i + 1;
      $('[data-order="up"]', li).disabled = i === 0;
      $('[data-order="down"]', li).disabled = i === ids.length - 1;
      return li;
    }));
  };
  // Saves the order as it is on screen. The rest of the form is saved with its own button.
  let saving = Promise.resolve();
  const saveOrder = removed => {
    const ids = order(), msg = $('#orderMsg', box);
    if (!ids.length) return setMsg(msg, 'Keep at least one team in the draft. Nothing was saved.', 'error');
    saving = saving.then(() => api('/api/admin/draft', { method: 'PUT', body: { order: ids } }))
      .then(() => setMsg(msg, removed ? `${removed} will not pick in this draft. Saved.` : `Order saved: ${ids.length} teams.`, 'ok'))
      .catch(err => draw().then(() => setMsg($('#orderMsg', box), `${err.message} The order on screen is the saved one again.`, 'error')).catch(() => {}));
    return saving;
  };
  const addOption = id => {
    let select = $('#orderAdd', box);
    if (!select) {
      $('.toolbar', $('#draftForm', box)).insertAdjacentHTML('beforeend', '<label>Add a team back <select id="orderAdd"><option value="">Choose</option></select></label>');
      select = $('#orderAdd', box);
    }
    select.add(new Option(teamName(id), id));
  };
  // Drag and drop, with the mouse or a finger: the row follows the pointer up and down the list.
  box.onpointerdown = e => {
    const grip = e.target.closest('[data-grip]'), li = grip?.closest('li'), list = li?.parentElement;
    if (!grip || e.button > 0) return;
    e.preventDefault();
    const before = order().join();
    li.classList.add('dragging');
    // Listening on the page, not the handle: moving the row in the list would drop a pointer capture.
    const move = m => {
      for (const other of $$('li', list)) {
        if (other === li) continue;
        const r = other.getBoundingClientRect();
        if (m.clientY < r.top || m.clientY > r.bottom) continue;
        if (m.clientY < r.top + r.height / 2) other.before(li); else other.after(li);
        break;
      }
    };
    const done = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', done);
      document.removeEventListener('pointercancel', done);
      li.classList.remove('dragging');
      redraw(order());
      if (order().join() !== before) saveOrder();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', done);
    document.addEventListener('pointercancel', done);
  };
  const fail = err => draw(err.message, 'error').catch(() => {});
  box.onclick = async e => {
    const t = e.target.closest('[data-desk-draft], [data-order]');
    if (!t) return;
    try {
      if (t.dataset.order) {
        const ids = order(), i = ids.indexOf(Number(t.closest('li')?.dataset.id));
        if (t.dataset.order === 'shuffle') for (let k = ids.length - 1; k > 0; k--) { const j = Math.floor(Math.random() * (k + 1)); [ids[k], ids[j]] = [ids[j], ids[k]]; }
        else if (t.dataset.order === 'out') {
          if (ids.length === 1) return setMsg($('#orderMsg', box), 'Keep at least one team in the draft.', 'error');
          const [gone] = ids.splice(i, 1);
          redraw(ids);
          addOption(gone);
          await saveOrder(teamName(gone));
          return;
        } else { const j = t.dataset.order === 'up' ? i - 1 : i + 1; [ids[i], ids[j]] = [ids[j], ids[i]]; }
        redraw(ids);
        await saveOrder();
        return;
      }
      const what = t.dataset.deskDraft;
      if (what === 'create') { await api('/api/admin/draft', { method: 'POST' }); await store.refresh(); return; }
      if (what === 'delete') {
        if (!confirm('Delete this draft, its picks and its pool? Rosters stay as they are.')) return;
        await api('/api/admin/draft', { method: 'DELETE' });
        await store.refresh();
        return;
      }
      if (what === 'pool') {
        const id = Number($('#poolAdd', box).value);
        if (!id) return;
        await api('/api/draft/entry', { method: 'POST', body: { in: true, player_id: id } });
        await draw('Added to the pool.');
      }
    } catch (err) { fail(err); }
  };
  box.onchange = e => {
    if (e.target.id !== 'orderAdd' || !e.target.value) return;
    redraw([...order(), Number(e.target.value)]);
    e.target.selectedOptions[0].remove();
    saveOrder();
  };
  box.onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(e.target), time = v => (v ? new Date(v).toISOString() : null);
    const body = { name: f.get('name'), starts_at: time(f.get('starts_at')), declare_by: time(f.get('declare_by')), pick_seconds: Number(f.get('pick_seconds')) };
    if (f.has('rounds')) body.rounds = Number(f.get('rounds'));
    if ($('[data-order="shuffle"]', box)) body.order = order();
    try {
      await saving;
      await api('/api/admin/draft', { method: 'PUT', body });
      await draw('Draft settings saved.');
    } catch (err) { fail(err); }
  };
  await draw().catch(err => { box.innerHTML = `<h3>Draft</h3><p class="msg error">${esc(err.message)}</p>`; });
}
