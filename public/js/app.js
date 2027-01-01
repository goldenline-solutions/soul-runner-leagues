// Router, navigation and the roster editor dialog.
import { store, load, esc, api, $, SLOTS, setMsg, formData, currentWeek, pad2, teamLogo, shrinkLogo } from './core.js';
import * as v from './views.js';
import { scorer } from './scorer.js';
import { desk } from './desk.js';
import { renderTicker } from './ticker.js';
import { scheduling, leaveScheduling } from './scheduling.js';
import { history } from './history.js';
import { board, freeAgents } from './board.js';
import { draft } from './draft.js';

// [route, page title, view, options]
//   nav:   shorter label for the nav bar
//   under: no nav item of its own; highlights that route's item instead (league switch pages)
//   staff: nav item only shows for the commissioner (the page itself still opens, with a login form)
//   admin: commissioner only
//   when:  the page exists only while this returns true
// A league's landing page. 'affiliate' is the G-League's id in the database.
const leaguePage = id => Object.assign(() => v.league(id), { after: el => v.league.after(id, el) });

const PAGES = [
  ['overview', 'About', v.overview, { nav: 'Home' }],
  ['premier', 'Premier League', leaguePage('premier'), { nav: 'Premier' }],
  ['gleague', 'G-League', leaguePage('affiliate')],
  ['premierTeams', 'Premier Teams', () => v.teams('premier'), { nav: 'Teams' }],
  ['gleagueTeams', 'G-League Teams', () => v.teams('affiliate'), { under: 'premierTeams' }],
  ['schedule', 'Premier Schedule', () => v.schedule('premier'), { nav: 'Schedule' }],
  ['gleagueSchedule', 'G-League Schedule', () => v.schedule('affiliate'), { under: 'schedule' }],
  ['scheduling', 'Scheduling', scheduling, { nav: 'Game Times', when: () => store.data.me.scheduling }],
  // The pre-season draft: shown once a commissioner has set one up (commissioners) or announced it.
  ['draft', 'Draft', draft, { when: () => store.data.me.draft && Boolean(store.data.draft) }],
  // Everyone with an approved sign-up, and free agents, with the 2K stats read from their screenshots.
  ['registered', 'Registered Players', board, { nav: 'Registered Players', when: () => store.data.me.signup || store.data.me.stat_cards }],
  // The same list, only players without a team: for owners to scout.
  ['freeagents', 'Free Agents', freeAgents, { nav: 'Free Agents', when: () => store.data.me.signup || store.data.me.stat_cards }],
  ['standings', 'Standings', v.standingsView],
  ['stats', 'Player Stats', v.stats],
  ['awards', 'Awards Race', v.awards],
  ['history', 'Past Seasons', history, { when: () => store.data.past_seasons?.length > 0 }],
  ['allstar', 'All-Star Game', v.allstar],
  ['playoffs', 'Playoffs', v.playoffs],
  ['news', "Tyreek's Desk: News and Notes", v.news, { nav: "Tyreek's Desk" }],
  ['rules', 'League Rules', v.rules, { nav: 'Rules' }],
  ['sponsors', 'Sponsors', v.sponsors],
  ['players', 'Player Registration', v.registration, { nav: 'Register to Play', cta: true }],
  // Team owner and sponsor forms: a page of its own, linked from the footer only.
  ['partners', 'Team & Sponsor Registration', v.partners, { footer: true }],
  ['game', 'Upload Results', scorer, { staff: true }],
  ['desk', "Commissioner's Desk", desk, { admin: true }],
];
const HIDDEN = { box: v.box, player: v.player, team: v.team, claim: v.claimFinder };
const HIDDEN_UNDER = { box: 'schedule', player: 'stats', team: 'premierTeams', claim: 'stats' };
// Old addresses from before the Affiliate League became the G-League.
const MOVED = { affiliate: 'gleagueTeams', affiliateSchedule: 'gleagueSchedule' };

function parseHash() {
  const [path, query = ''] = location.hash.replace(/^#\/?/, '').split('?');
  const [name, id] = path.split('/');
  return { name: name || 'overview', id, query: new URLSearchParams(query) };
}

export async function refresh() {
  await load();
  renderTicker();
  render();
}
store.refresh = refresh;
store.render = () => render();
// Only the menus: for when a count in them changed and the page itself must stay as it is.
let navActive = 'overview';
store.nav = () => renderNav(navActive);

function renderNav(active) {
  navActive = active;
  const admin = store.data.me.admin;
  const current = PAGES.find(p => p[0] === active)?.[3]?.under || HIDDEN_UNDER[active] || active;
  // Claims and registrations waiting for a commissioner (only sent to commissioners).
  const { pending } = store.data.me;
  const waiting = (pending?.claims ?? 0) + (pending?.registrations ?? 0);
  const link = ([id, label, , opt = {}], cls = '') => {
    const on = id === current, text = esc(opt.nav || label), n = id === 'desk' ? waiting : 0;
    return `<a href="#${id}" class="${cls}${opt.cta ? ' nav-cta' : ''}${on ? ' active' : ''}" ${on ? 'aria-current="page"' : ''}${n ? ` aria-label="${text}, ${n} waiting"` : ''}>${text}${n ? ` (${n})` : ''}</a>`;
  };
  const isStaff = p => p[3]?.admin || p[3]?.staff;
  const shown = p => !p[3]?.under && (!p[3]?.when || p[3].when());
  // Commissioner links sit in the top bar on wide screens and at the end of the nav row on phones.
  $('#nav').innerHTML = PAGES.filter(p => shown(p) && !isStaff(p) && !p[3]?.footer).map(p => link(p)).join('')
    + (admin ? PAGES.filter(isStaff).map(p => link(p, 'staff-nav')).join('') : '') + discordButton('staff-nav');
  // Same links at the bottom of every page, so nobody has to scroll back up to change pages.
  $('#footerNav').innerHTML = PAGES.filter(p => shown(p) && (!isStaff(p) || admin))
    .map(p => link(p, isStaff(p) ? 'staff-foot' : '')).join('');
  const cw = currentWeek('premier');
  $('#headerMeta').innerHTML = draftChip() + (cw
    ? `<a class="live-chip${cw.live ? ' live' : ''}" href="#schedule"><span class="dot" aria-hidden="true"></span><span class="live-label">${cw.live ? 'This weekend' : 'Up next'} · </span>Weekend ${pad2(cw.week.number)}<span class="live-date"> · ${esc(cw.week.date_label)}</span></a>`
    : '') + (admin ? `<span class="staff-links">${PAGES.filter(isStaff).map(p => link(p, 'staff-link')).join('')}</span>` : '') + `<span class="staff-links">${discordButton('staff-link')}</span>`;
  $('#headerMeta').classList.toggle('has-staff', admin);
  fitNav();
  if (DESKTOP.matches) $('#nav .active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  const { user, discord_login: discordLogin } = store.data.me;
  // Players, team owners and commissioners all use the same Discord login.
  const discord = user
    ? `<span class="muted">Logged in as ${esc(user.name)}</span> · ${store.data.me.player_id ? `<a class="muted" href="#player/${store.data.me.player_id}">My profile</a> · `
      : store.data.me.pending_id ? `<a class="muted" href="#player/${store.data.me.pending_id}">Profile claim waiting for approval</a> · `
        : `<a class="muted" href="${store.data.me.suggest_id ? `#player/${store.data.me.suggest_id}` : '#claim'}">Claim your profile</a> · `}<button class="link-btn" data-discord-logout>Log out</button>`
    : discordLogin ? '<a class="muted" href="/api/auth/discord">Log in with Discord</a> <span class="muted small">(players, team owners, commissioners)</span>' : '';
  // A commissioner by Discord role has one login to leave (the Discord one, above); the password
  // session has its own log out.
  const via = store.data.me.admin_via;
  $('#footerAuth').innerHTML = [discord, admin
    ? `<span class="muted">Commissioner mode${via === 'discord' ? ' (Discord role)' : ''}</span>${via === 'discord' ? '' : ' · <button class="link-btn" data-logout>Log out</button>'}`
    : `<a class="muted" href="#game">Commissioner password login</a>${store.data.me.roles_expired ? ' · <a class="muted" href="/api/auth/discord">Log in again to renew your Discord roles</a>' : ''}`].filter(Boolean).join(' · ');
}

// A chip in the header while a draft is coming up or under way.
function draftChip() {
  const d = store.data.me.draft && store.data.draft;
  if (!d || !['open', 'live', 'paused'].includes(d.status)) return '';
  const live = d.status !== 'open';
  const when = d.starts_at ? new Date(d.starts_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'soon';
  return `<a class="live-chip draft-chip${live ? ' live' : ''}" href="#draft"><span class="dot" aria-hidden="true"></span>${live ? 'Draft live now' : `Draft · ${esc(when)}`}</a>`;
}

// "Log in with Discord", or the logged-in person's name (a link to their profile, their waiting
// claim, or the profile to claim). Top right on wide screens (cls 'staff-link', with a log out
// button); at the end of the menu on phones ('staff-nav'; logging out is in the footer).
function discordButton(cls) {
  const { user, discord_login: enabled, player_id: mine, pending_id: pending, suggest_id: suggest } = store.data.me;
  if (!user) return enabled ? `<a class="${cls}" href="/api/auth/discord">Log in with Discord</a>` : '';
  const profile = mine || pending || suggest;
  const title = mine ? 'Your profile' : pending ? 'Your profile claim is waiting for approval' : 'Claim your profile';
  const name = `<a class="${cls}" href="${profile ? `#player/${profile}` : '#claim'}" title="${title}">${esc(user.name)}</a>`;
  // Nobody's profile yet: say so next to the name, since the name alone does not look like a link to it.
  const nudge = profile ? '' : ` <a class="${cls} claim-nudge" href="#claim">Claim your profile</a>`;
  // Their sign-up: approved, or still waiting for a commissioner.
  const reg = store.data.me.registration;
  const chip = !reg ? '' : reg.status === 'approved'
    ? ` <a class="${cls} reg-chip" href="#registered" title="You are registered. See the list of registered players.">Registered ✓</a>`
    : ` <a class="${cls} reg-chip waiting" href="#registered" title="A commissioner has not approved your registration yet.">Registration pending</a>`;
  if (cls === 'staff-nav') return name + chip + nudge;
  return `${name}${chip}${nudge} <button class="link-btn" data-discord-logout>Log out</button>`;
}

function render() {
  const { name, id, query } = parseHash();
  if (MOVED[name]) {
    location.replace(`#${MOVED[name]}${query.size ? `?${query}` : ''}`);
    return;
  }
  const page = PAGES.find(p => p[0] === name && (!p[3]?.when || p[3].when()));
  const view = page?.[2] || HIDDEN[name] || v.overview;
  if (page?.[3]?.admin && !store.data.me.admin) {
    location.hash = '#game';
    return;
  }
  renderNav(page || HIDDEN[name] ? name : 'overview');
  const container = document.createElement('div');
  container.className = 'page';
  container.innerHTML = view(id, query);
  $('#view').replaceChildren(container);
  document.title = page && name !== 'overview'
    ? `${page[1]} · Soul Runner NBA 2k27 PC Leagues` : 'Soul Runner Presents: NBA 2k27 PC Leagues';
  const t = name === 'team' && store.data.teamById.get(Number(id));
  if (t) document.title = `${t.name} · Soul Runner NBA 2k27 PC Leagues`;
  view.after?.(container, id, query)?.catch?.(showError(container));
}

const showError = container => err => {
  container.insertAdjacentHTML('afterbegin', `<p class="msg error">${esc(err.message)}</p>`);
};

// ---------- roster editor ----------

function openRosterEditor(teamId) {
  const t = store.data.teamById.get(Number(teamId));
  if (!t) return;
  const roster = store.data.rosterByTeam.get(t.id) || {};
  const dialog = $('#dialog');
  const onRoster = SLOTS.filter(([key]) => roster[key]?.tag);
  const input = (name, label, value, type = 'text', extra = '') =>
    `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${extra}></label>`;
  dialog.innerHTML = `
    <div class="dialog-heading"><h2 id="dialogTitle">${esc(t.name)} · Update Roster</h2><button type="button" class="btn-ghost" data-close>Close</button></div>
    <section class="logo-editor" aria-label="Team logo">
      <div id="logoPreview">${teamLogo(t, 'lg')}</div>
      <div>
        <strong>Team logo / mascot</strong>
        <p class="muted small">PNG, JPG or WebP. It fills the team page banner, so a wide or busy image works well; the middle shows best. Resized to 1200 px. Saves as soon as you pick it.</p>
        <label class="promo-link btn-small file-btn">${t.logo_version > 0 ? 'Replace logo' : 'Upload logo'}<input type="file" id="logoFile" accept="image/png,image/jpeg,image/webp"></label>
        ${t.logo_version > 0 ? '<button type="button" class="btn-ghost btn-small" id="logoRemove">Remove</button>' : ''}
        <p class="msg" id="logoMsg" role="status"></p>
      </div>
    </section>
    <form id="rosterForm">
      <div class="registration-grid">
        ${input('owner_coach', 'Owner/Coach', t.owner_coach)}
        ${input('stream_url', 'Twitch.tv Stream', t.stream_url, 'url', 'placeholder="https://twitch.tv/…"')}
        ${input('affiliated_teams', 'Affiliated Team(s)', t.affiliated_teams)}
        ${SLOTS.map(([key, label]) => input(`slot_${key}`, label, roster[key]?.tag || '', 'text', 'placeholder="Discord Tag" list="playerTags"')).join('')}
      </div>
      <datalist id="playerTags">${store.data.players.map(p => `<option value="${esc(p.tag)}">`).join('')}</datalist>
      <p class="muted">Roster player slots use Discord tags. New tags become league players automatically.</p>
      <button>Save roster</button> <button type="button" class="btn-ghost" data-close>Cancel</button>
      <p class="msg" role="status"></p>
    </form>
    <section aria-label="Free agency">
      <h3 class="team-section-title">Send a player to free agency</h3>
      ${onRoster.length ? `<ol class="roster">${onRoster.map(([key]) => `<li><span class="pos">${key}</span><span>${esc(roster[key].tag)}</span>
        <button type="button" class="btn-ghost btn-small" data-free-agency="${roster[key].player_id}">Send to free agency</button></li>`).join('')}</ol>`
    : '<p class="muted">Nobody is on this roster.</p>'}
      <p class="muted small">Takes the player off this team right away. In Discord the bot removes the team role and gives the free agent role.</p>
      <p class="msg" id="freeAgencyMsg" role="status"></p>
    </section>
    <section aria-label="Owners and captains">
      <h3 class="team-section-title">Owners and captains</h3>
      <div id="staffList"><p class="muted">Loading…</p></div>
      <div class="registration-grid">
        <label>Position<select id="staffRole"><option value="captain">Captain</option><option value="owner">Owner</option></select></label>
        <label>Player<select id="staffPlayer"></select></label>
      </div>
      <button type="button" id="staffAdd">Add</button>
      <p class="muted small">A captain comes from this team's roster. An owner can also be someone who does not play for the team. A player has to have logged in to the site with Discord first. The bot gives them the team role and the Owner or Captain role.</p>
      <p class="msg" id="staffMsg" role="status"></p>
    </section>`;
  dialog.showModal();
  dialog.onchange = null;
  dialog.onclick = async e => {
    const release = e.target.closest('[data-free-agency]');
    if (!release) return;
    const tag = store.data.players.find(p => p.id === Number(release.dataset.freeAgency))?.tag || 'this player';
    if (!confirm(`Send ${tag} to free agency? They leave ${t.name} right away. The bot also changes their Discord roles.`)) return;
    try {
      await api(`/api/admin/teams/${t.id}/free-agency`, { method: 'POST', body: { player_id: Number(release.dataset.freeAgency) } });
      await refresh();
      openRosterEditor(t.id);
      setMsg($('#freeAgencyMsg'), 'Sent to free agency.', 'ok');
    } catch (err) {
      setMsg($('#freeAgencyMsg'), err.message, 'error');
    }
  };
  const showStaff = staff => {
    $('#staffList').innerHTML = staff.length
      ? `<ol class="roster">${staff.map(st => `<li><span class="pos">${st.role === 'owner' ? 'OWN' : 'CAP'}</span><span>${esc(st.discord_name)}</span>
        <button type="button" class="btn-ghost btn-small" data-staff-remove="${esc(st.discord_id)}" data-name="${esc(st.discord_name)}">Remove</button></li>`).join('')}</ol>`
      : '<p class="muted">No owner or captain set.</p>';
  };
  // Captains: this team's players only. Owners: this team's players, then everyone else who has logged in.
  const staffOptions = () => {
    const byId = new Map(store.data.players.map(p => [p.id, p]));
    const mine = SLOTS.map(([key]) => roster[key]).filter(r => r?.tag).map(r => byId.get(r.player_id) ?? { id: r.player_id, tag: r.tag, linked: false });
    const option = p => `<option value="${p.id}"${p.linked ? '' : ' disabled'}>${esc(p.tag)}${p.linked ? '' : ' (has not logged in yet)'}</option>`;
    const others = $('#staffRole').value === 'owner' ? store.data.players.filter(p => p.linked && !mine.some(m => m.id === p.id)) : [];
    $('#staffPlayer').innerHTML = `<option value="">Choose a player</option>${mine.length ? `<optgroup label="${esc(t.name)}">${mine.map(option).join('')}</optgroup>` : ''}`
      + (others.length ? `<optgroup label="Not on this team">${others.map(option).join('')}</optgroup>` : '');
  };
  staffOptions();
  $('#staffRole').onchange = staffOptions;
  const staffCall = (path, options) => api(`/api/admin/teams/${t.id}/staff${path}`, options).then(showStaff)
    .catch(err => setMsg($('#staffMsg'), err.message, 'error'));
  staffCall('');
  $('#staffAdd').onclick = () => {
    setMsg($('#staffMsg'), '');
    staffCall('', { method: 'POST', body: { player_id: Number($('#staffPlayer').value), role: $('#staffRole').value } });
  };
  $('#staffList').onclick = e => {
    const remove = e.target.closest('[data-staff-remove]');
    if (remove && confirm(`Remove ${remove.dataset.name} as owner or captain of ${t.name}? The bot also changes their Discord roles.`)) staffCall(`/${remove.dataset.staffRemove}`, { method: 'DELETE' });
  };
  const afterLogo = async text => {
    await refresh(); // re-renders the page behind the dialog with the new logo
    openRosterEditor(t.id);
    setMsg($('#logoMsg'), text, 'ok');
  };
  $('#logoFile').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    const msg = $('#logoMsg');
    setMsg(msg, 'Uploading…');
    try {
      const image = await shrinkLogo(file);
      await api(`/api/admin/teams/${t.id}/logo`, { method: 'PUT', body: { image } });
      await afterLogo('Logo saved.');
    } catch (err) {
      setMsg(msg, err.message || 'That file could not be read as an image.', 'error');
    }
  };
  if ($('#logoRemove')) {
    $('#logoRemove').onclick = async () => {
      try {
        await api(`/api/admin/teams/${t.id}/logo`, { method: 'DELETE' });
        await afterLogo('Logo removed.');
      } catch (err) {
        setMsg($('#logoMsg'), err.message, 'error');
      }
    };
  }
  $('#rosterForm').onsubmit = async e => {
    e.preventDefault();
    const data = formData(e.target);
    const body = { ...data, roster: Object.fromEntries(SLOTS.map(([key]) => [key, data[`slot_${key}`]])) };
    try {
      await api(`/api/admin/teams/${t.id}`, { method: 'PUT', body });
      dialog.close();
      await refresh();
    } catch (err) {
      setMsg($('#rosterForm .msg'), err.message, 'error');
    }
  };
}

// ---------- roster manager for a team's owners ----------
// Sign a free agent, release a player, change a slot. src/roster.js enforces the limits.

function openRosterManager(teamId, message = '') {
  const t = store.data.teamById.get(Number(teamId));
  if (!t) return;
  const roster = store.data.rosterByTeam.get(t.id) || {};
  const empty = SLOTS.filter(([key]) => !roster[key]?.tag);
  const freeAgents = store.data.players.filter(p => p.free_agent);
  const slotOptions = empty.map(([key, label]) => `<option value="${key}">${esc(label)}</option>`).join('');
  const dialog = $('#dialog');
  dialog.innerHTML = `
    <div class="dialog-heading"><h2 id="dialogTitle">${esc(t.name)} · Manage Roster</h2><button type="button" class="btn-ghost" data-close>Close</button></div>
    <section aria-label="Roster">
      <h3 class="team-section-title">Roster</h3>
      <ol class="roster">${SLOTS.map(([key]) => `<li><span class="pos">${key}</span>${roster[key]?.tag
    ? `<span>${esc(roster[key].tag)}</span><span class="roster-tools">
          ${empty.length ? `<select data-move="${roster[key].player_id}" aria-label="Move ${esc(roster[key].tag)} to another slot"><option value="">Move to…</option>${slotOptions}</select>` : ''}
          <button type="button" class="btn-ghost btn-small" data-release="${roster[key].player_id}">Release</button></span>`
    : '<span class="tba">Empty</span>'}</li>`).join('')}</ol>
      <p class="muted small">A released player goes to free agency. In Discord the bot updates their roles.</p>
    </section>
    <section aria-label="Sign a free agent">
      <h3 class="team-section-title">Sign a free agent</h3>
      ${!empty.length ? '<p class="muted">The roster is full. Release someone first.</p>'
    : !freeAgents.length ? '<p class="muted">There are no free agents right now.</p>'
      : `<div class="registration-grid">
        <label>Free agent<select id="signPlayer">${freeAgents.map(p => `<option value="${p.id}">${esc(p.tag)}</option>`).join('')}</select></label>
        <label>Slot<select id="signSlot">${slotOptions}</select></label>
      </div>
      <button type="button" id="signButton">Sign player</button>`}
      <p class="muted small">Trades and signing a player who is not a free agent go through a commissioner.</p>
    </section>
    <section aria-label="Captain">
      <h3 class="team-section-title">Captain</h3>
      <p class="muted small">Your captain can pick for ${esc(t.name)} in the draft and schedule its games. They have to be on the roster and logged in to the site with Discord.</p>
      <div class="toolbar"><label>Captain<select id="captainPick" disabled><option value="">Loading…</option></select></label>
        <button type="button" id="captainSave" disabled>Save captain</button></div>
      <p class="msg" id="captainMsg" role="status"></p>
    </section>
    <p class="msg" id="managerMsg" role="status"></p>`;
  if (!dialog.open) dialog.showModal();
  setMsg($('#managerMsg'), message, message ? 'ok' : '');
  const showCaptain = ({ captain }) => {
    const onRoster = SLOTS.map(([key]) => roster[key]).filter(r => r?.tag);
    const linked = id => store.data.players.find(p => p.id === id)?.linked;
    const pick = $('#captainPick');
    if (!pick) return;
    pick.innerHTML = `<option value="">No captain</option>${captain && !onRoster.some(r => r.player_id === captain.player_id) ? `<option value="${captain.player_id ?? ''}" selected>${esc(captain.name)} (not on the roster)</option>` : ''}`
      + onRoster.map(r => `<option value="${r.player_id}"${captain?.player_id === r.player_id ? ' selected' : ''}>${esc(r.tag)}${linked(r.player_id) ? '' : ' (has not logged in yet)'}</option>`).join('');
    pick.disabled = $('#captainSave').disabled = false;
  };
  api(`/api/teams/${t.id}/captain`).then(showCaptain).catch(err => setMsg($('#captainMsg'), err.message, 'error'));
  const call = async (action, body, done) => {
    try {
      await api(`/api/teams/${t.id}/roster/${action}`, { method: 'POST', body });
      await refresh();
      openRosterManager(t.id, done);
    } catch (err) {
      setMsg($('#managerMsg'), err.message, 'error');
    }
  };
  dialog.onclick = e => {
    const release = e.target.closest('[data-release]');
    const tag = release && (store.data.players.find(p => p.id === Number(release.dataset.release))?.tag || 'this player');
    if (release && confirm(`Release ${tag} to free agency? The bot also changes their Discord roles.`)) call('release', { player_id: Number(release.dataset.release) }, `Released ${tag} to free agency.`);
    if (e.target.id === 'signButton') call('sign', { player_id: Number($('#signPlayer').value), slot: $('#signSlot').value }, 'Signed.');
    if (e.target.id === 'captainSave') {
      const playerId = Number($('#captainPick').value) || null;
      api(`/api/teams/${t.id}/captain`, { method: 'PUT', body: { player_id: playerId } })
        .then(r => { showCaptain(r); setMsg($('#captainMsg'), r.captain ? `${r.captain.name} is the captain now. The bot gives them the Captain role in Discord.` : 'This team has no captain now.', 'ok'); })
        .catch(err => setMsg($('#captainMsg'), err.message, 'error'));
    }
  };
  dialog.onchange = e => {
    const move = e.target.closest('[data-move]');
    if (move?.value) call('slot', { player_id: Number(move.dataset.move), slot: move.value }, 'Slot changed.');
  };
}

// ---------- global events ----------

document.addEventListener('click', async e => {
  // Discord sends everyone back to the front page: remember the page they logged in from.
  if (e.target.closest('a[href="/api/auth/discord"]')) remember(location.hash);
  const scroll = e.target.closest('[data-scroll]');
  if (scroll) {
    e.preventDefault();
    document.getElementById(scroll.getAttribute('href').slice(1))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (e.target.closest('[data-close]')) return $('#dialog').close();
  const edit = e.target.closest('[data-edit-team]');
  if (edit) return openRosterEditor(edit.dataset.editTeam);
  const claim = e.target.closest('[data-claim], [data-unclaim]');
  if (claim) {
    try {
      await api(`/api/players/${claim.dataset.claim || claim.dataset.unclaim}/claim`, { method: claim.dataset.claim ? 'POST' : 'DELETE' });
      await refresh();
    } catch (err) {
      setMsg($('#claimMsg'), err.message, 'error');
    }
    return;
  }
  const manage = e.target.closest('[data-manage-team]');
  if (manage) return openRosterManager(manage.dataset.manageTeam);
  const out = e.target.closest('[data-discord-logout], [data-logout]');
  if (!out) return;
  const inFooter = Boolean(out.closest('#footerAuth'));
  try {
    if (out.matches('[data-discord-logout]')) await api('/api/auth/logout', { method: 'POST', body: {} });
    else {
      await api('/api/logout', { method: 'POST', body: {} });
      location.hash = '#overview';
    }
    await refresh();
  } catch (err) {
    // Next to the button that was pressed: the footer, or the top of the page for the header one.
    const text = `<p class="msg error" role="alert">Could not log out: ${esc(err.message)}</p>`;
    if (inFooter) $('#footerAuth').insertAdjacentHTML('beforeend', text);
    else $('#view').insertAdjacentHTML('afterbegin', text);
  }
});

// The page to come back to after a Discord login, kept for this tab only.
const AFTER_LOGIN = 'sr-after-login';
function remember(hash) {
  try { sessionStorage.setItem(AFTER_LOGIN, hash); } catch { /* storage is off: land on the front page */ }
}
function afterLogin() {
  let back = '';
  try {
    back = sessionStorage.getItem(AFTER_LOGIN) || '';
    sessionStorage.removeItem(AFTER_LOGIN);
  } catch { /* storage is off */ }
  if (!back.startsWith('#')) back = '';
  // The server sends a login that did not finish to /?login=failed.
  if (new URLSearchParams(location.search).get('login') === 'failed') {
    // Drop the ?login=failed, and put them back on the page they tried to log in from.
    const moved = back && !location.hash;
    window.history.replaceState(null, '', location.pathname + (location.hash || back));
    if (moved) render();
    $('#view').insertAdjacentHTML('afterbegin', `<p class="msg error login-note" role="alert">Discord login did not finish. ${store.data.me.discord_login ? '<a href="/api/auth/discord">Try again</a>.' : 'Try again.'}</p>`);
    return;
  }
  if (back && store.data.me.user && back !== location.hash) location.replace(back);
}

document.addEventListener('change', e => {
  const filter = e.target.closest('[data-team-filter]');
  if (!filter) return;
  const { name } = parseHash();
  location.hash = filter.value ? `#${name}?team=${filter.value}` : `#${name}`;
});

// ---------- phone menu ----------
// Below 901px the nav becomes a full-screen menu behind the hamburger button.

const DESKTOP = matchMedia('(min-width: 901px)');

// On a laptop the link row is wider than the screen and scrolls sideways. Mark it then, so the
// styles can keep "Register to Play" in view at the right edge.
function fitNav() {
  const nav = $('#nav');
  nav.classList.toggle('nav-overflow', DESKTOP.matches && nav.scrollWidth > nav.clientWidth + 1);
}
window.addEventListener('resize', fitNav);
document.fonts?.ready.then(fitNav); // the links get wider once the real font is in

function setMenu(open) {
  const header = $('.site-header'), toggle = $('#menuToggle');
  header.classList.toggle('menu-open', open);
  document.body.classList.toggle('menu-open', open);
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  for (const el of [$('#view'), $('.site-footer')]) el.inert = open; // keep Tab inside the open menu
  if (open) ($('#nav a.active') || $('#nav a'))?.focus({ preventScroll: true });
}
const menuOpen = () => $('.site-header').classList.contains('menu-open');

$('#menuToggle').addEventListener('click', () => setMenu(!menuOpen()));
$('#nav').addEventListener('click', e => { if (e.target.closest('a') && menuOpen()) setMenu(false); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && menuOpen()) {
    setMenu(false);
    $('#menuToggle').focus();
  }
});
DESKTOP.addEventListener('change', e => { if (e.matches && menuOpen()) setMenu(false); });

let restoring = false; // true while the address is being put back after "stay on this page"
window.addEventListener('hashchange', e => {
  if (!store.data) return; // still loading; the first render picks up the new hash
  if (restoring) { restoring = false; return; }
  // Unsaved availability: ask first, and on "Cancel" put the address back without redrawing.
  if (e.oldURL && e.oldURL !== e.newURL && !leaveScheduling()) {
    restoring = true;
    location.replace(e.oldURL);
    return;
  }
  render();
  window.scrollTo(0, 0);
});

refresh().then(afterLogin).catch(err => {
  $('#view').innerHTML = `<div class="panel"><h2>Couldn't load the league</h2><p>${esc(err.message)}</p></div>`;
});
