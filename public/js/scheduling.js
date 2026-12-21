// The Scheduling page (#scheduling): game times that are set, a player's weekly availability,
// and for a team's owners and captains the best times for each matchup with the requests going
// back and forth. Rules live in src/schedule.js; the Discord bot posts every request too.
import { store, esc, api, $, $$, setMsg, gameTime, teamName, pad2 } from './core.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first on screen; the saved week starts on Sunday
const hourLabel = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const toLocalInput = iso => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
};
const STATUS = {
  pending: 'Waiting for an answer', accepted: 'Accepted', denied: 'Denied', countered: 'Another time suggested',
  cancelled: 'Cancelled', expired: 'Expired', superseded: 'Replaced',
};

// page state, kept across re-renders of the same visit
const state = { teamId: null, playerId: null, availability: null, loadedFor: null, weekly: null, overrides: [], tz: null, dirty: false };
let flash = null; // { series, text }: what the last request action did, shown once after the redraw

// Unsaved availability: app.js asks this before it changes page. False means stay.
export function leaveScheduling() {
  if (!state.dirty) return true;
  if (!confirm('Leave without saving your availability?')) return false;
  state.dirty = false;
  return true;
}
window.addEventListener('beforeunload', e => {
  if (!state.dirty) return;
  e.preventDefault();
  e.returnValue = ''; // older browsers need this to show their "leave site?" box
});

export function scheduling(_id, query) {
  const { me } = store.data;
  // A commissioner can fill in a week for any player: #scheduling?player=ID (linked from the roster chips below).
  const other = me.admin ? store.data.players.find(p => p.id === Number(query?.get('player'))) : null;
  state.playerId = other?.id ?? me.player_id;
  const now = Date.now();
  const games = store.data.series.filter(s => s.scheduled_at && new Date(s.scheduled_at).getTime() > now - 2 * 3600e3)
    .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  const teams = me.admin ? store.data.teams : store.data.teams.filter(t => me.schedules.includes(t.id));
  if (!teams.some(t => t.id === state.teamId)) state.teamId = (teams.find(t => me.schedules.includes(t.id)) ?? teams[0])?.id ?? null;
  return `<div class="panel scheduling">
    <div class="page-head"><div><h2>Scheduling</h2>
      <p>Players say when they can play. Owners and captains pick a time that suits both rosters and ask the other team. An accepted time shows here and on the schedule.</p></div></div>

    <section class="section" aria-labelledby="gameTimesHeading">
      <h3 class="team-section-title" id="gameTimesHeading">Game times</h3>
      ${games.length ? `<ul class="game-times">${games.map(s => `<li><time datetime="${esc(s.scheduled_at)}">${esc(gameTime(s.scheduled_at))}</time>
        <span><a href="#team/${s.home_team_id}">${esc(teamName(s.home_team_id))}</a> vs <a href="#team/${s.away_team_id}">${esc(teamName(s.away_team_id))}</a></span>
        <span class="muted">${esc(roundOf(s))}</span></li>`).join('')}</ul>
        <p class="muted small">Times are shown in your time zone (${esc(browserTz())}). Every matchup is a best of 3, played back to back.</p>`
    : '<p class="muted">No game times are set yet.</p>'}
    </section>

    <section class="section" aria-labelledby="availabilityHeading">
      <h3 class="team-section-title" id="availabilityHeading">${other ? `Availability: ${esc(other.tag)}` : 'My availability'}</h3>
      ${other ? '<div id="availability"><p class="muted">Loading…</p></div>' : !me.user ? (me.discord_login ? '<p><a class="promo-link" href="/api/auth/discord">Log in with Discord</a></p><p class="muted">Log in to fill in when you can play.</p>'
    : '<p class="muted">Discord login is not set up on this site.</p>')
    : !me.player_id ? `<p>Your Discord account is not linked to a player profile yet. <a href="${me.suggest_id ? `#player/${me.suggest_id}` : '#claim'}">Claim your profile</a> first; then you can fill in when you can play.</p>`
      : '<div id="availability"><p class="muted">Loading…</p></div>'}
    </section>

    ${teams.length ? `<section class="section" aria-labelledby="teamSchedulingHeading">
      <h3 class="team-section-title" id="teamSchedulingHeading">Team scheduling</h3>
      ${teams.length > 1 ? `<label class="team-pick">Team <select id="schedTeam">${teams.map(t => `<option value="${t.id}"${t.id === state.teamId ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>` : ''}
      <div id="teamScheduling"><p class="muted">Loading…</p></div>
    </section>` : ''}
  </div>`;
}

function roundOf(s) {
  const league = store.data.leagueById.get(s.league_id)?.name ?? '';
  const week = store.data.weekById.get(s.week_id);
  return `${league} · ${week ? `Weekend ${pad2(week.number)}` : s.label || 'Playoffs'}`;
}

scheduling.after = async el => {
  const jobs = [];
  if ($('#availability', el)) jobs.push(loadAvailability(el));
  if ($('#teamScheduling', el)) jobs.push(loadTeam(el));
  const pick = $('#schedTeam', el);
  if (pick) pick.onchange = () => { state.teamId = Number(pick.value); loadTeam(el).catch(showIn($('#teamScheduling', el))); };
  await Promise.all(jobs);
};

const showIn = box => err => { if (box) box.innerHTML = `<p class="msg error">${esc(err.message)}</p>`; };

// ---------- my availability ----------

async function loadAvailability(el) {
  const box = $('#availability', el);
  // The page redraws after a request is sent or answered: keep hours that are marked but not saved.
  if (state.dirty && state.availability && state.loadedFor === state.playerId) {
    renderAvailability(box);
    setMsg($('#avMsg', box), 'Not saved yet.');
    return;
  }
  try {
    const a = await api(`/api/players/${state.playerId}/availability`);
    state.availability = a;
    state.loadedFor = state.playerId;
    state.tz = a.tz || browserTz();
    state.weekly = (a.weekly || '0'.repeat(168)).split('');
    state.overrides = a.overrides.map(o => ({ ...o }));
    state.dirty = false;
    renderAvailability(box);
  } catch (err) {
    showIn(box)(err);
  }
}

function renderAvailability(box) {
  const a = state.availability, here = browserTz();
  const zones = [...new Set([state.tz, here])];
  const cell = (dow, h) => {
    const on = state.weekly[dow * 24 + h] === '1';
    return `<td><button type="button" class="av-cell${on ? ' on' : ''}" data-i="${dow * 24 + h}" aria-pressed="${on}" aria-label="${DAYS[dow]} ${hourLabel(h)}"></button></td>`;
  };
  box.innerHTML = `
    <p>${a.weekly ? `Last saved ${esc(new Date(a.updated_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}.` : '<strong>You have not filled this in yet.</strong>'}
      Mark every hour you can usually <em>start or be in</em> a game. Click a box, or drag across several. A matchup takes about two hours.</p>
    <div class="av-tools">
      <label>Time zone <select id="avTz">${zones.map(z => `<option${z === state.tz ? ' selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
      <button type="button" class="btn-ghost btn-small" data-preset="evenings">Evenings, every day</button>
      <button type="button" class="btn-ghost btn-small" data-preset="weekend">Weekend evenings</button>
      <button type="button" class="btn-ghost btn-small" data-preset="clear">Clear</button>
    </div>
    <div class="table-wrap av-wrap"><table class="av-grid">
      <thead><tr><th></th>${WEEK_ORDER.map(d => `<th scope="col">${DAYS[d].slice(0, 3)}</th>`).join('')}</tr></thead>
      <tbody>${Array.from({ length: 24 }, (_, h) => `<tr><th scope="row">${hourLabel(h)}</th>${WEEK_ORDER.map(d => cell(d, h)).join('')}</tr>`).join('')}</tbody>
    </table></div>
    <h4 class="av-sub">Dates that are different</h4>
    <p class="muted small">A day off, or a day with other hours. It replaces your usual hours for that date only.</p>
    <ul class="av-overrides" id="avOverrides"></ul>
    <div class="av-tools">
      <label>Date <input type="date" id="ovDay" min="${new Date().toLocaleDateString('en-CA')}"></label>
      <label>That day I <select id="ovKind"><option value="off">cannot play</option><option value="hours">can play from…</option></select></label>
      <label class="ov-hours" hidden>From <select id="ovFrom">${hourOptions(19)}</select></label>
      <label class="ov-hours" hidden>Until <select id="ovTo">${hourOptions(23, true)}</select></label>
      <button type="button" class="btn-ghost btn-small" id="ovAdd">Add date</button>
    </div>
    <p><button type="button" id="avSave">Save availability</button> <span class="msg" id="avMsg" role="status"></span></p>`;
  renderOverrides(box);

  const grid = $('.av-grid', box);
  const set = (btn, on) => {
    state.weekly[Number(btn.dataset.i)] = on ? '1' : '0';
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    markDirty(box);
  };
  let painting = null; // true / false while a drag is marking / clearing boxes
  grid.onpointerdown = e => {
    const btn = e.target.closest('.av-cell');
    if (!btn) return;
    painting = !btn.classList.contains('on');
    set(btn, painting);
    if (e.pointerType !== 'mouse') painting = null; // touch: one box per tap, so the page can still scroll
    else e.preventDefault();
  };
  grid.onpointerover = e => {
    const btn = e.target.closest('.av-cell');
    if (btn && painting !== null && e.buttons === 1) set(btn, painting);
  };
  grid.onclick = e => { // keyboard: Enter or Space on a box
    const btn = e.target.closest('.av-cell');
    if (btn && e.detail === 0) set(btn, !btn.classList.contains('on'));
  };

  $('.av-tools', box).onclick = e => {
    const preset = e.target.closest('[data-preset]')?.dataset.preset;
    if (!preset) return;
    if (preset === 'clear') state.weekly.fill('0');
    else for (const d of preset === 'weekend' ? [5, 6, 0] : [0, 1, 2, 3, 4, 5, 6]) for (let h = 19; h < 24; h++) state.weekly[d * 24 + h] = '1';
    for (const btn of $$('.av-cell', box)) {
      const on = state.weekly[Number(btn.dataset.i)] === '1';
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    markDirty(box);
  };
  $('#avTz', box).onchange = e => { state.tz = e.target.value; markDirty(box); };
  $('#ovKind', box).onchange = e => { for (const l of $$('.ov-hours', box)) l.hidden = e.target.value !== 'hours'; };
  $('#ovAdd', box).onclick = () => {
    const day = $('#ovDay', box).value;
    if (!day) return setMsg($('#avMsg', box), 'Choose a date first.', 'error');
    let hours = '0'.repeat(24);
    if ($('#ovKind', box).value === 'hours') {
      const from = Number($('#ovFrom', box).value), to = Number($('#ovTo', box).value);
      if (to <= from) return setMsg($('#avMsg', box), 'The end has to be after the start.', 'error');
      hours = Array.from({ length: 24 }, (_, h) => (h >= from && h < to ? '1' : '0')).join('');
    }
    state.overrides = [...state.overrides.filter(o => o.day !== day), { day, hours }].sort((x, y) => x.day.localeCompare(y.day));
    renderOverrides(box);
    markDirty(box);
  };
  $('#avOverrides', box).onclick = e => {
    const remove = e.target.closest('[data-remove-day]');
    if (!remove) return;
    state.overrides = state.overrides.filter(o => o.day !== remove.dataset.removeDay);
    renderOverrides(box);
    markDirty(box);
  };
  $('#avSave', box).onclick = async () => {
    const msg = $('#avMsg', box);
    setMsg(msg, 'Saving…');
    try {
      state.availability = await api(`/api/players/${state.playerId}/availability`, {
        method: 'PUT', body: { tz: state.tz, weekly: state.weekly.join(''), overrides: state.overrides },
      });
      state.dirty = false;
      setMsg(msg, 'Saved. Your team\'s owners and captains now see these times.', 'ok');
      const team = $('#teamScheduling');
      if (team) loadTeam(document).catch(() => {});
    } catch (err) {
      setMsg(msg, err.message, 'error');
    }
  };
}

function markDirty(box) {
  state.dirty = true;
  setMsg($('#avMsg', box), 'Not saved yet.');
}

const hourOptions = (selected, end = false) => Array.from({ length: 24 }, (_, i) => {
  const h = end ? i + 1 : i;
  return `<option value="${h}"${h === selected ? ' selected' : ''}>${h === 24 ? 'midnight' : hourLabel(h)}</option>`;
}).join('');

function describeHours(hours) {
  if (!hours.includes('1')) return 'cannot play';
  const runs = [];
  for (let h = 0; h < 24; h++) {
    if (hours[h] !== '1') continue;
    const from = h;
    while (h < 24 && hours[h] === '1') h++;
    runs.push(`${hourLabel(from)} to ${h === 24 ? 'midnight' : hourLabel(h)}`);
  }
  return `can play ${runs.join(', ')}`;
}

function renderOverrides(box) {
  $('#avOverrides', box).innerHTML = state.overrides.length
    ? state.overrides.map(o => `<li><strong>${esc(new Date(`${o.day}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }))}</strong>
      <span>${esc(describeHours(o.hours))}</span> <button type="button" class="btn-ghost btn-small" data-remove-day="${esc(o.day)}">Remove</button></li>`).join('')
    : '<li class="muted">None.</li>';
}

// ---------- team scheduling ----------

async function loadTeam(el) {
  const box = $('#teamScheduling', el);
  if (!box || !state.teamId) return;
  try {
    renderTeam(box, await api(`/api/teams/${state.teamId}/scheduling`));
  } catch (err) {
    showIn(box)(err);
  }
}

function renderTeam(box, data) {
  const missing = data.players.filter(p => !p.submitted);
  box.innerHTML = `
    <div class="sched-roster">
      <span class="eyebrow">${esc(data.team.name.toUpperCase())} · AVAILABILITY FILLED IN</span>
      <ul class="chips">${data.players.map(p => `<li class="chip${p.submitted ? ' ok' : ' missing'}">${store.data.me.admin ? `<a href="#scheduling?player=${p.id}" title="Fill in or change this player's week">${esc(p.tag)}</a>` : esc(p.tag)}${p.submitted ? '' : ' · not yet'}</li>`).join('') || '<li class="muted">Nobody is on this roster.</li>'}</ul>
      ${missing.length ? `<p class="muted small">${missing.length} of ${data.players.length} still to fill in their week. Recommendations only count players who have. They need a claimed profile, then this page.</p>` : ''}
    </div>
    ${data.matchups.length ? data.matchups.map(m => matchupCard(m, data)).join('') : '<p class="muted">No matchups left to schedule.</p>'}`;

  if (flash) {
    const card = $(`.sched-card[data-series="${flash.series}"]`, box);
    if (card) setMsg($('.msg', card), flash.text, 'ok');
    else box.insertAdjacentHTML('afterbegin', `<p class="msg ok" role="status">${esc(flash.text)}</p>`);
    flash = null;
  }

  box.onclick = async e => {
    const card = e.target.closest('.sched-card');
    if (!card) return;
    const msg = $('.msg', card), when = $('[name=when]', card), note = $('[name=message]', card);
    const pick = e.target.closest('[data-pick]');
    if (pick) {
      when.value = toLocalInput(pick.dataset.pick);
      for (const b of $$('[data-pick].picked', card)) b.classList.remove('picked');
      pick.classList.add('picked');
      when.focus();
      return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const { act: action, request } = act.dataset;
    if (action === 'suggest') { // answer a request with another time: the form below sends it
      card.dataset.counter = request;
      $('.sched-send', card).textContent = 'Send this time instead';
      setMsg(msg, 'Pick or type the time you can play, then press "Send this time instead".');
      when.focus();
      return;
    }
    if (action === 'deny' && card.dataset.deny !== request) { // first press: ask for a reason, the second press sends it
      card.dataset.deny = request;
      act.textContent = 'Confirm deny';
      $('.note-label', card).textContent = 'Reason (optional)';
      note.placeholder = '';
      setMsg(msg, 'Add a reason if you want, then press "Confirm deny".');
      note.focus();
      return;
    }
    const call = (path, body = {}, method = 'POST') => api(path, { method, body });
    const opponent = $('h4 a', card).textContent;
    let done;
    try {
      act.disabled = true;
      if (action === 'send' || action === 'set') {
        if (!when.value) throw new Error('Choose a date and time first.');
        const at = new Date(when.value).toISOString();
        if (action === 'set') await call(`/api/admin/series/${card.dataset.series}/time`, { at }, 'PUT');
        else if (card.dataset.counter) await call(`/api/schedule/requests/${card.dataset.counter}/counter`, { at, message: note.value });
        else await call(`/api/series/${card.dataset.series}/requests`, { at, message: note.value, team_id: data.team.id });
        done = action === 'set' ? 'Game time set.' : card.dataset.counter ? `New time sent to ${opponent}.` : `Request sent to ${opponent}.`;
      } else if (action === 'clear') {
        await call(`/api/admin/series/${card.dataset.series}/time`, { at: null }, 'PUT');
        done = 'Game time cleared.';
      } else {
        await call(`/api/schedule/requests/${request}/${action}`, action === 'deny' ? { note: note.value } : {});
        done = { accept: 'Accepted. The game time is set.', deny: 'Request denied.', cancel: 'Request cancelled.' }[action];
      }
      if (done) flash = { series: card.dataset.series, text: done };
      await store.refresh(); // game times on every page come from the same data
    } catch (err) {
      act.disabled = false;
      setMsg(msg, err.message, 'error');
    }
  };
}

function matchupCard(m, data) {
  const admin = store.data.me.admin;
  const pending = m.requests.filter(r => r.status === 'pending');
  const incoming = pending.filter(r => r.to_team_id === data.team.id), outgoing = pending.filter(r => r.from_team_id === data.team.id);
  const history = m.requests.filter(r => r.status !== 'pending').slice(0, 4);
  const said = r => (r.message ? `<q>${esc(r.message)}</q>` : '');
  return `<article class="sched-card" data-series="${m.series_id}">
    <header><div><span class="eyebrow">${esc(m.league.toUpperCase())} · ${esc(m.round.toUpperCase())}${m.makeup ? ' · MAKE-UP' : ''}</span>
      <h4>vs <a href="#team/${m.opponent_id}">${esc(m.opponent)}</a></h4></div>
      ${m.scheduled_at ? `<p class="sched-set"><span class="badge live">GAME TIME</span> <time datetime="${esc(m.scheduled_at)}">${esc(gameTime(m.scheduled_at))}</time></p>`
    : `<p class="muted">${esc(m.date_label || 'No game time yet')}</p>`}</header>

    ${incoming.map(r => `<div class="sched-request incoming"><p><strong>${esc(r.from_team)}</strong> ask to play <strong><time datetime="${esc(r.proposed_at)}">${esc(gameTime(r.proposed_at))}</time></strong>. ${said(r)} <span class="muted">(${esc(r.created_by)})</span></p>
      <p><button type="button" data-act="accept" data-request="${r.id}">Accept</button>
      <button type="button" class="btn-ghost" data-act="suggest" data-request="${r.id}">Suggest another time</button>
      <button type="button" class="btn-ghost" data-act="deny" data-request="${r.id}">Deny</button></p></div>`).join('')}
    ${outgoing.map(r => `<div class="sched-request"><p>You asked <strong>${esc(r.to_team)}</strong> for <strong><time datetime="${esc(r.proposed_at)}">${esc(gameTime(r.proposed_at))}</time></strong>. ${said(r)} <span class="muted">Waiting for their answer.</span>
      <button type="button" class="btn-ghost btn-small" data-act="cancel" data-request="${r.id}">Cancel request</button></p></div>`).join('')}

    <div class="sched-times">
      <span class="eyebrow">BEST TIMES${m.window.weekend ? ' THIS WEEKEND' : ' IN THE NEXT 7 DAYS'}</span>
      ${m.recommended.length ? `<div class="sched-picks">${m.recommended.map((r, i) => `<button type="button" class="btn-ghost sched-pick${r.full ? ' full' : ''}" data-pick="${esc(r.at)}">
        <strong>${esc(gameTime(r.at))}</strong><span>${i === 0 ? 'Best · ' : ''}you ${r.mine}/${m.mine.roster} · them ${r.theirs}/${m.theirs.roster}${r.full ? ' · full five each' : ''}</span></button>`).join('')}</div>`
    : `<p class="muted">Nothing to recommend yet: nobody on either roster has filled in their availability${m.mine.submitted + m.theirs.submitted ? ' for these days' : ''}.</p>`}
      <p class="muted small">Filled in: your team ${m.mine.submitted} of ${m.mine.roster}, ${esc(m.opponent)} ${m.theirs.submitted} of ${m.theirs.roster}. Counts are players free for the whole two hours.</p>
      ${heat(m)}
    </div>

    <div class="sched-form">
      <label>Date and time (your time zone)<input type="datetime-local" name="when" step="900"></label>
      <label><span class="note-label">Note for ${esc(m.opponent)} (optional)</span><input type="text" name="message" maxlength="300" placeholder="We can also do Sunday if that is easier"></label>
      <div><button type="button" class="sched-send" data-act="send">${m.scheduled_at ? 'Ask to move the game' : 'Send request'}</button>
        ${admin ? `<button type="button" class="btn-ghost" data-act="set">Set as game time (commissioner)</button>${m.scheduled_at ? ' <button type="button" class="btn-ghost" data-act="clear">Clear game time</button>' : ''}` : ''}</div>
      <p class="msg" role="status"></p>
    </div>
    ${history.length ? `<details class="sched-history"><summary>Earlier requests</summary><ul>${history.map(r => `<li>${esc(r.from_team)} → ${esc(r.to_team)}: ${esc(gameTime(r.proposed_at))} · <strong>${esc(STATUS[r.status] || r.status)}</strong>${r.responded_by ? ` by ${esc(r.responded_by)}` : ''}${r.response_note ? `: <q>${esc(r.response_note)}</q>` : ''}</li>`).join('')}</ul></details>` : ''}
  </article>`;
}

// Hour-by-hour picture of the window: one row per day (in the viewer's time zone), darker = more
// of your players free; a ring = the other team has a full five too.
function heat(m) {
  const live = m.slots.filter(s => s.mine + s.theirs > 0);
  if (!live.length) return '';
  const hours = live.map(s => new Date(s.at).getHours());
  const lo = Math.max(0, Math.min(...hours) - 1), hi = Math.min(23, Math.max(...hours) + 1);
  const days = new Map();
  for (const s of m.slots) {
    const d = new Date(s.at), key = d.toLocaleDateString('en-CA');
    if (!days.has(key)) days.set(key, { label: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }), cells: new Map() });
    days.get(key).cells.set(d.getHours(), s);
  }
  const cols = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  const cell = s => {
    if (!s) return '<td></td>';
    const title = `${gameTime(s.at)}: you ${s.mine}/${m.mine.roster}${s.out.length ? ` (out: ${s.out.join(', ')})` : ''} · them ${s.theirs}/${m.theirs.roster}${s.clash ? ' · overlaps another game' : ''}`;
    return `<td><button type="button" class="heat h${Math.min(s.mine, 5)}${s.theirs >= 5 ? ' both' : ''}${s.clash ? ' clash' : ''}" data-pick="${esc(s.at)}" title="${esc(title)}" aria-label="${esc(title)}">${s.mine || ''}</button></td>`;
  };
  return `<details class="sched-heat"><summary>Hour by hour</summary>
    <div class="table-wrap"><table class="heat-grid">
      <thead><tr><th></th>${cols.map(h => `<th scope="col">${h % 12 || 12}${h < 12 ? 'a' : 'p'}</th>`).join('')}</tr></thead>
      <tbody>${[...days.values()].filter(d => cols.some(h => d.cells.has(h))).map(d => `<tr><th scope="row">${esc(d.label)}</th>${cols.map(h => cell(d.cells.get(h))).join('')}</tr>`).join('')}</tbody>
    </table></div>
    <p class="muted small">The number is how many of your players are free for a game starting then; a ring means ${esc(m.opponent)} has five or more free too. Click a box to use that time.</p>
  </details>`;
}
