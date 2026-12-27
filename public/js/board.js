// Registered Players: everyone whose sign-up a commissioner approved, and free agents, with the 2K
// stats read from the screenshots they sent (src/statcards.js). Players check here that they are
// registered; owners scout here before the draft. Stats are self-reported; league stats, when a
// player has any, are on their profile.
import { $, api, esc, store } from './core.js';

const COLUMNS = ['GP', 'WIN%', 'PPG', 'RPG', 'APG', 'SPG', 'BPG', 'TOPG', 'FG%', '3PT%', 'FT%'];
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'];
const WANTS = { premier: 'Premier', gleague: 'G-League' };
const state = { mode: null, pos: '', league: '', team: '', q: '', sort: 'PPG', dir: -1, data: null };

// What the logged-in person's own sign-up is doing, at the top of the page.
function mine() {
  const { me } = store.data;
  const reg = me.registration;
  if (reg?.status === 'approved') return `<p class="reg-status ok" role="status"><strong>You are registered</strong> for the ${WANTS[reg.league]} league. Your registration is approved.</p>`;
  if (reg) return '<p class="reg-status" role="status"><strong>Registration received.</strong> A commissioner has not approved it yet. Your name shows here once they do.</p>';
  if (me.user && me.signup) return '<p class="reg-status" role="status">You have not registered yet. <a href="#players">Register to play</a>.</p>';
  if (!me.user && me.discord_login) return '<p class="muted"><a href="/api/auth/discord">Log in with Discord</a> to see whether your own registration is approved.</p>';
  return '';
}

export function board() {
  return `<div class="panel"><h2>Registered Players</h2>
    ${mine()}
    <p class="muted">Everyone whose registration a commissioner has approved, and free agents. The 2K stats are read from
      the screenshots players sent in: self-reported from the game, not from league play. Open a player for their full profile.</p>
    <div id="boardBody"><p class="muted">Loading players…</p></div>
  </div>`;
}

const num = v => (v === undefined || v === '' ? null : Number(String(v).replace('%', '')));
const posList = p => p.positions.split(',').map(s => s.trim()).filter(Boolean);

function render(el) {
  const { modes, players } = state.data;
  const body = $('#boardBody', el);
  if (!players.length) {
    body.innerHTML = '<p>No registered players yet. Players show here once a commissioner approves their registration.</p>';
    return;
  }
  if (!modes.some(m => m.mode === state.mode)) {
    // Open on the mode most players have stats for.
    state.mode = [...modes].sort((a, b) => players.filter(p => p.modes[b.mode]).length - players.filter(p => p.modes[a.mode]).length)[0]?.mode ?? '';
  }
  const q = state.q.trim().toLowerCase();
  const teamName = p => (p.team_id === null ? '' : store.data.teams.find(t => t.id === p.team_id)?.name ?? '');
  const shown = players.filter(p => (!state.pos || posList(p).includes(state.pos)) && (!state.league || p.league === state.league)
    && (!state.team || (state.team === 'fa') === (p.team_id === null))
    && (!q || p.tag.toLowerCase().includes(q) || teamName(p).toLowerCase().includes(q)));
  const stat = (p, key) => num(p.modes[state.mode]?.[key]);
  const byName = (a, b) => a.tag.localeCompare(b.tag, undefined, { sensitivity: 'base' });
  const sorted = [...shown].sort((a, b) => {
    if (state.sort === 'player') return byName(a, b) * state.dir;
    const x = stat(a, state.sort), y = stat(b, state.sort);
    if (x === null || y === null) return (x === null) - (y === null) || byName(a, b); // no number: always last
    return (x - y) * state.dir || byName(a, b);
  });
  const head = (key, label, cls = '') => `<th${cls ? ` class="${cls}"` : ''} ${state.sort === key ? `aria-sort="${state.dir < 0 ? 'descending' : 'ascending'}"` : ''}><button data-board-sort="${key}">${label}</button></th>`;
  const withStats = players.filter(p => Object.keys(p.modes).length).length;
  const option = (value, label, picked) => `<option value="${value}" ${picked === value ? 'selected' : ''}>${label}</option>`;
  // Typing in the search box redraws the list: keep the cursor where it was.
  const typing = document.activeElement?.id === 'boardSearch' ? document.activeElement.selectionStart : null;
  body.innerHTML = `
    <div class="toolbar">
      <label>Search <input id="boardSearch" type="search" placeholder="Player or team name" autocomplete="off" value="${esc(state.q)}"></label>
      ${modes.length ? `<label>2K mode <select data-board="mode">${modes.map(m => option(m.mode, `${esc(m.name)} (${players.filter(p => p.modes[m.mode]).length})`, state.mode)).join('')}</select></label>` : ''}
      <label>Position <select data-board="pos">${option('', 'All positions', state.pos)}${POSITIONS.map(p => option(p, p, state.pos)).join('')}</select></label>
      <label>Signed up for <select data-board="league">${option('', 'Either league', state.league)}${Object.entries(WANTS).map(([k, v]) => option(k, v, state.league)).join('')}</select></label>
      <label>Team <select data-board="team">${option('', 'Everyone', state.team)}${option('fa', 'Free agents only', state.team)}${option('team', 'On a team', state.team)}</select></label>
    </div>
    <p class="muted" role="status">${shown.length} of ${players.length} players shown. ${players.filter(p => p.league).length} registered, ${withStats} with 2K stats.</p>
    ${shown.length ? `<div class="table-wrap"><table class="data-table board-table">
      <thead><tr>${head('player', 'Player')}<th>Registered</th><th>Team</th><th>Pos</th>${COLUMNS.map(c => head(c, c, 'num')).join('')}</tr></thead>
      <tbody>${sorted.map(p => {
    const stats = p.modes[state.mode];
    const others = Object.keys(p.modes).filter(m => m !== state.mode).map(m => modes.find(x => x.mode === m)?.name).filter(Boolean);
    return `<tr${p.id === store.data.me.player_id ? ' class="mine"' : ''}><td><a href="#player/${p.id}">${esc(p.tag)}</a>${p.id === store.data.me.player_id ? ' <span class="muted small">(you)</span>' : ''}</td>
          <td>${p.league ? `<span class="badge reg">✓ ${WANTS[p.league].toUpperCase()}</span>` : '<span class="muted">Not yet</span>'}</td>
          <td>${p.team_id === null ? '<span class="muted">Free agent</span>' : `<a href="#team/${p.team_id}">${esc(teamName(p))}</a>`}</td>
          <td>${posList(p).map(esc).join(' / ') || '<span class="muted">–</span>'}</td>
          ${stats ? COLUMNS.map(c => `<td class="num">${esc(stats[c] ?? '–')}</td>`).join('')
    : `<td class="muted" colspan="${COLUMNS.length}">${others.length ? `No stats for this mode. Has ${esc(others.join(', '))}.` : 'No 2K stats sent in yet.'}</td>`}
        </tr>`;
  }).join('')}</tbody>
    </table></div>` : `<p>No player matches${q ? ` "${esc(state.q)}"` : ' those filters'}. A name that is missing has not been approved yet, or has not registered.</p>`}
    ${store.data.me.player_id ? `<p class="muted">Your numbers missing or out of date? Add screenshots on <a href="#player/${store.data.me.player_id}">your profile</a>.</p>` : ''}`;
  if (typing !== null) {
    const box = $('#boardSearch', el);
    box.focus();
    box.setSelectionRange(typing, typing);
  }
}

board.after = async el => {
  el.addEventListener('change', e => {
    const key = e.target.dataset.board;
    if (!key) return;
    state[key] = e.target.value;
    render(el);
  });
  el.addEventListener('input', e => {
    if (e.target.id !== 'boardSearch') return;
    state.q = e.target.value;
    render(el);
  });
  el.addEventListener('click', e => {
    const key = e.target.closest('[data-board-sort]')?.dataset.boardSort;
    if (!key) return;
    state.dir = state.sort === key ? -state.dir : key === 'player' ? 1 : -1;
    state.sort = key;
    render(el);
  });
  try {
    state.data = await api('/api/registered');
    render(el);
  } catch (err) {
    $('#boardBody', el).innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
};
