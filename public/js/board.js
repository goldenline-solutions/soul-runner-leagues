// The Free Agent Board: everyone without a team, with the 2K stats read from the screenshots they
// sent (src/statcards.js). Owners scout here before the draft. Stats are self-reported; league
// stats, when a player has any, are on their profile.
import { $, api, esc, store } from './core.js';

const COLUMNS = ['GP', 'WIN%', 'PPG', 'RPG', 'APG', 'SPG', 'BPG', 'TOPG', 'FG%', '3PT%', 'FT%'];
const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'];
const WANTS = { premier: 'Premier', gleague: 'G-League' };
const state = { mode: null, pos: '', league: '', sort: 'PPG', dir: -1, data: null };

export function board() {
  return `<div class="panel"><h2>Free Agent Board</h2>
    <p class="muted">Players without a team, with the 2K stats read from the screenshots they sent in. These numbers are
      self-reported from the game, not from league play. Open a player for their full profile.</p>
    <div id="boardBody"><p class="muted">Loading free agents…</p></div>
  </div>`;
}

const num = v => (v === undefined || v === '' ? null : Number(String(v).replace('%', '')));
const posList = p => p.positions.split(',').map(s => s.trim()).filter(Boolean);

function render(el) {
  const { modes, players } = state.data;
  const body = $('#boardBody', el);
  if (!players.length) {
    body.innerHTML = '<p>No free agents yet. Players show here once a commissioner approves their registration.</p>';
    return;
  }
  if (!modes.some(m => m.mode === state.mode)) {
    // Open on the mode most players have stats for.
    state.mode = [...modes].sort((a, b) => players.filter(p => p.modes[b.mode]).length - players.filter(p => p.modes[a.mode]).length)[0]?.mode ?? '';
  }
  const shown = players.filter(p => (!state.pos || posList(p).includes(state.pos)) && (!state.league || p.league === state.league));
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
  body.innerHTML = `
    <div class="toolbar">
      ${modes.length ? `<label>2K mode <select data-board="mode">${modes.map(m => option(m.mode, `${esc(m.name)} (${players.filter(p => p.modes[m.mode]).length})`, state.mode)).join('')}</select></label>` : ''}
      <label>Position <select data-board="pos">${option('', 'All positions', state.pos)}${POSITIONS.map(p => option(p, p, state.pos)).join('')}</select></label>
      <label>Signed up for <select data-board="league">${option('', 'Either league', state.league)}${Object.entries(WANTS).map(([k, v]) => option(k, v, state.league)).join('')}</select></label>
    </div>
    <p class="muted" role="status">${shown.length} of ${players.length} free agents shown. ${withStats} have 2K stats.</p>
    ${shown.length ? `<div class="table-wrap"><table class="data-table board-table">
      <thead><tr>${head('player', 'Player')}<th>Pos</th><th>Signed up for</th>${COLUMNS.map(c => head(c, c, 'num')).join('')}</tr></thead>
      <tbody>${sorted.map(p => {
    const stats = p.modes[state.mode];
    const others = Object.keys(p.modes).filter(m => m !== state.mode).map(m => modes.find(x => x.mode === m)?.name).filter(Boolean);
    return `<tr><td><a href="#player/${p.id}">${esc(p.tag)}</a></td>
          <td>${posList(p).map(esc).join(' / ') || '<span class="muted">–</span>'}</td>
          <td>${WANTS[p.league] ?? '<span class="muted">–</span>'}</td>
          ${stats ? COLUMNS.map(c => `<td class="num">${esc(stats[c] ?? '–')}</td>`).join('')
    : `<td class="muted" colspan="${COLUMNS.length}">${others.length ? `No stats for this mode. Has ${esc(others.join(', '))}.` : 'No 2K stats sent in yet.'}</td>`}
        </tr>`;
  }).join('')}</tbody>
    </table></div>` : '<p>No free agents match those filters.</p>'}
    ${store.data.me.player_id ? `<p class="muted">Your numbers missing or out of date? Add screenshots on <a href="#player/${store.data.me.player_id}">your profile</a>.</p>` : ''}`;
}

board.after = async el => {
  el.addEventListener('change', e => {
    const key = e.target.dataset.board;
    if (!key) return;
    state[key] = e.target.value;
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
    state.data = await api('/api/freeagents');
    render(el);
  } catch (err) {
    $('#boardBody', el).innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
};
