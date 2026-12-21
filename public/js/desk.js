// Commissioner's Desk: registrations inbox, news, All-Star, playoff seeding, backup.
import { store, esc, api, $, teamsIn, standings, seriesGames, setMsg, formData, load } from './core.js';
import { rosterNote } from './scorer.js';
import { draftDesk } from './draft.js';

const LABELS = {
  discordTag: 'Discord', steamTag: 'Steam', positions: 'Position(s)', recWinPercent: 'Rec Win %', fgShootingPercent: 'FG %',
  threePtShootingPercent: '3-pt %', crewName: 'Crew', type: 'Type', name: 'Name', email: 'E-mail', phone: 'Phone', description: 'Description',
};
const KIND_LABELS = { player: 'FREE AGENT', owner: 'OWNER', sponsor: 'SPONSOR' };
const LEAGUE_LABELS = { premier: 'Premier League', gleague: 'G-League' };
// A sign-up's weekly grid (168 hours, Sunday first) in words: "Mon 7 PM–12 AM · Sat 2 PM–6 PM".
function weekSummary(weekly) {
  const hour = h => `${h % 12 || 12} ${h % 24 < 12 ? 'AM' : 'PM'}`;
  const days = [1, 2, 3, 4, 5, 6, 0].map(d => {
    const spans = [];
    for (let h = 0; h < 24; h++) {
      if (weekly[d * 24 + h] !== '1') continue;
      const from = h;
      while (h < 24 && weekly[d * 24 + h] === '1') h++;
      spans.push(`${hour(from)}–${hour(h)}`);
    }
    return spans.length ? `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]} ${spans.join(', ')}` : '';
  }).filter(Boolean);
  return days.join(' · ') || 'No hours marked';
}
const SEEDS = { 1: [1, 8], 2: [4, 5], 3: [2, 7], 4: [3, 6] };
let filter = 'new';
let pastDoc = null;   // the season file chosen on this page, waiting for "Import"
let pastNote = '';    // what the last import did, shown once after the page redraws
let flash = null;     // { at: selector of a .msg, text }: what the last save did, shown once after a redraw

// The sections of this page, for the row of jump links under the heading.
const SECTIONS = [
  ['deskClaims', 'Profile claims'], ['deskRegs', 'Registrations'], ['deskNews', 'News'], ['deskRules', 'Rules'],
  ['deskRosters', 'Rosters'], ['deskPlayoffs', 'Playoffs'], ['deskAllstar', 'All-Star'], ['deskPast', 'Past seasons'],
  ['draftDesk', 'Draft'], ['deskBackup', 'Backup'],
];

export function desk() {
  const a = store.data.allstar || {};
  return `<div class="panel"><h2>Commissioner's Desk</h2>
    <p>Everything here is private to the commissioner. Scores and box scores live in <a href="#game">Upload Results</a>; rosters are edited from each team's card (pick a team in <a href="#premierTeams">Premier Teams</a> or <a href="#gleagueTeams">G-League Teams</a>).</p>
    <nav class="desk-jump" aria-label="Sections on this page"><span class="muted">Jump to</span>
      ${SECTIONS.filter(([id]) => id !== 'draftDesk' || store.data.me.draft).map(([id, label]) => `<a href="#${id}" data-scroll>${label}</a>`).join('')}</nav>

    <section class="registration-section" id="deskClaims"><h3>Profile claims</h3>
      <p class="muted">People logged in with Discord who say a player profile is theirs. Approving links the profile to that Discord account, and the bot gives the account its roles.</p>
      <div id="claimList" class="reg-list"><p class="muted">Loading…</p></div>
      <p class="msg" id="claimDeskMsg" role="status"></p>
    </section>

    <section class="registration-section" id="deskRegs"><h3>Registrations</h3>
      <div class="toolbar"><label>Show <select data-reg-filter>
        ${['new', 'approved', 'archived', 'all'].map(f => `<option value="${f}" ${f === filter ? 'selected' : ''}>${f[0].toUpperCase() + f.slice(1)}</option>`).join('')}
      </select></label> <button type="button" class="btn-small" id="regApproveAll" hidden></button></div>
      <p class="msg" id="regMsg" role="status"></p>
      <div id="regList" class="reg-list"><p class="muted">Loading…</p></div>
    </section>

    <section class="registration-section" id="deskNews"><h3>Post to Tyreek's Desk</h3>
      <form id="newsForm" class="stack">
        <label>Headline<input name="title" required maxlength="200"></label>
        <label>Story<textarea name="body" rows="6" required></textarea></label>
        <button>Publish</button><p class="msg" role="status"></p>
      </form>
      <div class="reg-list">${store.data.news.map(n => `<div class="reg-card"><strong>${esc(n.title)}</strong>
        <span class="muted small"> · ${esc(n.published_at.slice(0, 10))}</span>
        <button class="btn-danger btn-small" data-del-news="${n.id}">Delete</button></div>`).join('')}</div>
    </section>

    <section class="registration-section" id="deskRules"><h3>League Rules</h3>
      <p class="muted">Paste the rules straight from Discord. Discord formatting carries over: # headings, **bold**, *italic*, __underline__, - bullets, 1. numbered lists and &gt; quotes. Shown on the <a href="#rules">Rules</a> page.</p>
      <form id="rulesForm" class="stack">
        <label>Rules text<textarea name="text" rows="18" maxlength="60000" class="rules-input" spellcheck="true">${esc(store.data.rules?.text || '')}</textarea></label>
        <button>Save rules</button><p class="msg" role="status"></p>
      </form>
    </section>

    <section class="registration-section" id="deskRosters"><h3>Rosters from box scores</h3>
      <p class="muted">Saving a game puts anyone who isn't on a roster into an empty slot on the team they played for. This does the same for every game already saved. Nobody is moved or replaced.</p>
      <button class="btn-ghost" data-fill-rosters>Fill empty roster slots</button>
      <p class="msg" id="rosterMsg" role="status"></p>
    </section>

    <section class="registration-section" id="deskPlayoffs"><h3>Playoff matchups</h3>
      <p class="muted">Set teams once the regular season ends. "Fill from standings" seeds the quarterfinals 1v8, 4v5, 2v7, 3v6.</p>
      <button class="btn-ghost" data-fill-qf>Fill quarterfinals from standings</button>
      <div class="reg-list">${playoffRows()}</div>
      <p class="msg" id="playoffMsg" role="status"></p>
    </section>

    <section class="registration-section" id="deskAllstar"><h3>All-Star Game</h3>
      <form id="allstarForm" class="stack">
        <label>When (shown on the All-Star page)<input name="when" value="${esc(a.when || '')}" placeholder="Saturday, March 27 · 8 PM ET"></label>
        <label>All-Star Team 1 (one player per line)<textarea name="team1" rows="5">${esc((a.team1 || []).join('\n'))}</textarea></label>
        <label>All-Star Team 2 (one player per line)<textarea name="team2" rows="5">${esc((a.team2 || []).join('\n'))}</textarea></label>
        <label>Team 1 final score<input name="score1" type="number" min="0" value="${a.score1 ?? ''}"></label>
        <label>Team 2 final score<input name="score2" type="number" min="0" value="${a.score2 ?? ''}"></label>
        <button>Save All-Star details</button><p class="msg" role="status"></p>
      </form>
    </section>

    <section class="registration-section" id="deskPast"><h3>Past seasons</h3>
      <p class="muted">Load a finished season from another site. The file has to be a season export (the format and the prompt to make one are in the <code>season-import</code> folder). The season gets its own <a href="#history">Past Seasons</a> page and does not change the current teams, schedule or stats. Choosing a file only checks it; nothing is saved until you press Import.</p>
      <div class="reg-list">${(store.data.past_seasons || []).map(s => `<div class="reg-card"><a href="#history/${s.id}"><strong>${esc(s.name)}</strong></a>
        <span class="muted small"> · ${s.games} games · ${s.players} players, ${s.unlinked} without a profile here</span>
        <button class="btn-ghost btn-small" data-past-relink="${s.id}">Match players again</button>
        <button class="btn-danger btn-small" data-past-delete="${s.id}" data-name="${esc(s.name)}">Delete</button></div>`).join('')}</div>
      <p><label class="promo-link btn-small file-btn">Choose season file<input type="file" id="pastFile" accept="application/json,.json"></label></p>
      <div id="pastReport"></div>
      <p class="msg ${pastNote ? 'ok' : ''}" id="pastMsg" role="status">${esc(pastNote)}</p>
    </section>

    ${store.data.me.draft ? '<section class="registration-section" id="draftDesk"><h3>Draft</h3><p class="muted">Loading…</p></section>' : ''}

    <section class="registration-section" id="deskBackup"><h3>Backup</h3>
      <p>Download every table as one JSON file. Keep a copy somewhere safe each week.</p>
      <a class="promo-link" href="/api/admin/export" download="soul-runner-backup.json">Download data backup</a>
    </section>
  </div>`;
}

function playoffRows() {
  const options = (selected, league) => `<option value="">To be decided</option>${teamsIn(league).map(t =>
    `<option value="${t.id}" ${t.id === selected ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}`;
  return store.data.series.filter(s => s.stage !== 'regular').map(s => {
    const locked = seriesGames(s.id).length > 0;
    return `<form class="reg-card toolbar" data-series="${s.id}">
      <strong>${esc(s.label)}</strong>
      <label>Home <select name="home_team_id" ${locked ? 'disabled' : ''}>${options(s.home_team_id, s.league_id)}</select></label>
      <label>Away <select name="away_team_id" ${locked ? 'disabled' : ''}>${options(s.away_team_id, s.league_id)}</select></label>
      ${locked ? '<span class="muted small">Games recorded · locked</span>' : '<button class="btn-small">Save</button>'}
    </form>`;
  }).join('');
}

// After a decision on a claim or registration: fresh league data, the waiting count in the menu,
// and only the lists that changed. A full redraw would wipe a half-typed news post, rules edit
// or All-Star lineup.
async function reloadLists(el, ...lists) {
  await load();
  store.nav?.();
  await Promise.all(lists.map(list => list(el)));
}

desk.after = async el => {
  pastNote = '';
  if (flash && $(flash.at, el)) setMsg($(flash.at, el), flash.text, 'ok');
  flash = null;
  draftDesk($('#draftDesk', el));
  el.addEventListener('change', e => {
    if (e.target.id === 'pastFile') { checkPastFile(el, e.target.files[0]); return; }
    if (e.target.dataset.regFilter === undefined) return;
    filter = e.target.value;
    loadRegistrations(el);
  });
  el.addEventListener('click', async e => {
    const t = e.target;
    if (t.id === 'regApproveAll') {
      if (!confirm(`Approve all ${t.dataset.n} new player registrations? Each player is added to the league's players.`)) return;
      t.disabled = true;
      try {
        const done = await api('/api/admin/registrations/approve-players', { method: 'POST' });
        await reloadLists(el, loadRegistrations);
        t.disabled = false;
        setMsg($('#regMsg', el), `Approved ${done.approved} player registration${done.approved === 1 ? '' : 's'}.`, 'ok');
      } catch (err) {
        t.disabled = false;
        setMsg($('#regMsg', el), err.message, 'error');
      }
      return;
    }
    const status = t.closest('[data-reg-status]');
    if (status) {
      const { id, regStatus, name, kind } = status.dataset;
      status.disabled = true;
      try {
        await api(`/api/admin/registrations/${id}`, { method: 'PATCH', body: { status: regStatus } });
        await reloadLists(el, loadRegistrations);
        setMsg($('#regMsg', el), `${regStatus === 'archived' ? 'Archived' : kind === 'player' ? 'Approved' : 'Marked as handled:'} ${name}.`, 'ok');
      } catch (err) {
        status.disabled = false;
        setMsg($('#regMsg', el), err.message, 'error');
      }
      return;
    }
    const claim = t.closest('[data-claim-decide]');
    if (claim) {
      const { id, claimDecide, name, tag, merge } = claim.dataset;
      if (claimDecide === 'approve' && merge && !confirm(`Merge the profile "${merge}" into "${tag}"? Its games, roster spot and aliases move to ${tag} and the old profile is deleted. This cannot be undone.`)) return;
      claim.disabled = true;
      try {
        await api(`/api/admin/claims/${id}/${claimDecide}`, { method: 'POST' });
        await reloadLists(el, loadClaims);
        setMsg($('#claimDeskMsg', el), claimDecide === 'approve' ? `Approved: ${name} now has the profile ${tag}.` : `Rejected the claim from ${name}.`, 'ok');
      } catch (err) {
        claim.disabled = false;
        setMsg($('#claimDeskMsg', el), err.message, 'error');
      }
      return;
    }
    const delNews = t.closest('[data-del-news]');
    if (delNews && confirm('Delete this post?')) {
      try {
        await api(`/api/admin/news/${delNews.dataset.delNews}`, { method: 'DELETE' });
        flash = { at: '#newsForm .msg', text: 'Post deleted.' };
        await store.refresh();
      } catch (err) {
        flash = null;
        setMsg($('#newsForm .msg', el), err.message, 'error');
      }
      return;
    }
    if (t.closest('[data-past-import], [data-past-relink], [data-past-delete]')) { pastAction(el, t); return; }
    if (t.closest('[data-fill-qf]')) fillQuarterfinals(el);
    if (t.closest('[data-fill-rosters]')) {
      try {
        const r = await api('/api/admin/rosters/fill', { method: 'POST', body: {} });
        await load();
        setMsg($('#rosterMsg', el), rosterNote(r).trim() || 'Nothing to add: everyone in a box score is already on a roster.', 'ok');
      } catch (err) {
        setMsg($('#rosterMsg', el), err.message, 'error');
      }
    }
  });
  el.addEventListener('submit', async e => {
    const form = e.target;
    e.preventDefault();
    const msg = $('.msg', form) || $('#playoffMsg', el);
    try {
      if (form.id === 'newsForm') {
        await api('/api/admin/news', { method: 'POST', body: formData(form) });
        flash = { at: '#newsForm .msg', text: 'Published. It is on Tyreek\'s Desk now.' };
      }
      // All-Star details and a playoff matchup show what was just typed, so they save without a redraw.
      else if (form.id === 'allstarForm') {
        await api('/api/admin/allstar', { method: 'PUT', body: formData(form) });
        await load();
        setMsg(msg, 'All-Star details saved.', 'ok');
        return;
      }
      else if (form.id === 'rulesForm') {
        await api('/api/admin/rules', { method: 'PUT', body: formData(form) });
        await store.refresh();
        setMsg($('#rulesForm .msg'), 'Rules saved. See them on the Rules page.', 'ok');
        return;
      }
      else if (form.dataset.series) {
        await api(`/api/admin/series/${form.dataset.series}`, { method: 'PUT', body: formData(form) });
        await load();
        setMsg(msg, `${$('strong', form).textContent} matchup saved.`, 'ok');
        return;
      }
      else return;
      await store.refresh();
    } catch (err) {
      flash = null;
      setMsg(msg, err.message, 'error');
    }
  });
  await loadClaims(el);
  await loadRegistrations(el);
};

async function loadClaims(el) {
  const list = await api('/api/admin/claims');
  $('#claimList', el).innerHTML = list.length ? list.map(c => `<article class="reg-card">
      <strong>${esc(c.discord_name)}</strong> <span class="muted small">(Discord id ${esc(c.discord_id)})</span> says they are
      <a href="#player/${c.player_id}">${esc(c.tag)}</a> <span class="muted small">(${c.games} game${c.games === 1 ? '' : 's'}) · ${esc(String(c.created_at).slice(0, 10))}</span><br>
      ${c.merge_id ? `<span class="msg">Merge: this account already has the profile <a href="#player/${c.merge_id}">${esc(c.merge_tag)}</a> (${c.merge_games} game${c.merge_games === 1 ? '' : 's'}).
        Approving moves its games, roster spot and aliases onto ${esc(c.tag)}, keeps "${esc(c.merge_tag)}" as an alias, and deletes the old record. This cannot be undone.</span><br>` : ''}
      <button class="btn-small" data-claim-decide="approve" data-id="${c.id}" data-name="${esc(c.discord_name)}" data-tag="${esc(c.tag)}"${c.merge_id ? ` data-merge="${esc(c.merge_tag)}"` : ''}>${c.merge_id ? 'Approve and merge' : 'Approve'}</button>
      <button class="btn-ghost btn-small" data-claim-decide="reject" data-id="${c.id}" data-name="${esc(c.discord_name)}" data-tag="${esc(c.tag)}">Reject</button>
    </article>`).join('') : '<p class="muted">No claims waiting.</p>';
}

async function loadRegistrations(el) {
  const every = await api('/api/admin/registrations');
  const list = every.filter(r => filter === 'all' || r.status === filter);
  // One button for the whole pile of new player registrations (two or more).
  const waiting = every.filter(r => r.kind === 'player' && r.status === 'new').length, all = $('#regApproveAll', el);
  all.hidden = waiting < 2;
  all.dataset.n = waiting;
  all.textContent = `Approve all ${waiting} new players`;
  $('#regList', el).innerHTML = list.length ? list.map(r => {
    const d = r.data;
    const signup = d.form === 'signup';
    const shown = signup
      ? [['League', LEAGUE_LABELS[d.league] || d.league], ['Discord', d.discordId ? `${d.discordTag} (account found: approving links it)` : d.discordTag], ['Positions', d.positions], ['About', d.blurb],
        ['Referred by', d.referral || '—'], ['Usually free', `${weekSummary(d.weekly)} (${d.tz})`]]
      : Object.entries(d).filter(([k]) => k !== 'roster').map(([k, v]) => [LABELS[k] || k, v]);
    const fields = shown.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
    const shots = r.images ? `<div class="reg-shots">${Array.from({ length: r.images }, (_, i) => {
      const src = `/api/admin/registrations/${r.id}/images/${i + 1}`;
      return `<a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="Stats screenshot ${i + 1} from ${esc(d.discordTag)}" loading="lazy"></a>`;
    }).join('')}</div>` : '';
    const roster = d.roster?.filter(x => x.discordTag).map(x => `${x.slot}: ${x.discordTag}${x.positions ? ` (${x.positions})` : ''}`).join(' · ');
    const who = `data-id="${r.id}" data-kind="${esc(r.kind)}" data-name="${esc(d.discordTag || d.name || 'registration')}"`;
    return `<article class="reg-card">
      <span class="badge">${esc(signup ? 'PLAYER SIGN-UP' : KIND_LABELS[r.kind] || r.kind.toUpperCase())}</span> <span class="muted small">${esc(r.created_at)} · ${esc(r.status)}</span>
      <dl>${fields}${roster ? `<dt>Roster</dt><dd>${esc(roster)}</dd>` : ''}</dl>${shots}
      ${r.status !== 'approved' ? `<button class="btn-small" data-reg-status="approved" ${who}>${r.kind === 'player' ? 'Approve · add to league players' : 'Mark handled'}</button>` : ''}
      ${r.status !== 'archived' ? `<button class="btn-ghost btn-small" data-reg-status="archived" ${who}>Archive</button>` : ''}
    </article>`;
  }).join('') : `<p class="muted">No ${filter === 'all' ? '' : `${filter} `}registrations.</p>`;
}

async function fillQuarterfinals(el) {
  const table = standings('premier');
  const msg = $('#playoffMsg', el);
  try {
    for (const s of store.data.series.filter(x => x.stage === 'qf')) {
      if (seriesGames(s.id).length) continue;
      const [hi, lo] = SEEDS[s.slot];
      await api(`/api/admin/series/${s.id}`, {
        method: 'PUT', body: { home_team_id: table[hi - 1]?.team.id, away_team_id: table[lo - 1]?.team.id },
      });
    }
    flash = { at: '#playoffMsg', text: 'Quarterfinals filled from the standings.' };
    await store.refresh();
  } catch (err) {
    flash = null;
    setMsg(msg, err.message, 'error');
  }
}


// ---------- past seasons ----------

const namesList = (label, names) => (names.length ? `<details><summary>${label} (${names.length})</summary><p class="muted small">${names.map(esc).join(' · ')}</p></details>` : '');

// What the server found in a season file: counts, problems, and which names match a profile.
function pastReport(r) {
  const c = r.counts;
  const total = r.linked.length + r.unlinked.length + r.ambiguous.length;
  return `<article class="reg-card past-report">
    <strong>${esc(r.season || 'Season with no name')}</strong>
    <span class="muted small"> · ${c.leagues} league${c.leagues === 1 ? '' : 's'} · ${c.teams} teams · ${c.players} players · ${c.games} games · ${c.lines} box score lines</span>
    ${r.errors.length ? `<p class="msg error">This file cannot be imported yet. Fix these in the file, or ask for a new export:</p><ul>${r.errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
    ${r.replaces ? '<p class="msg">A season with this name is already here. Importing replaces it.</p>' : ''}
    <p>${r.linked.length} of ${total} names match a player profile on this site. The rest are shown as plain names, and can be matched later.</p>
    ${namesList('Matched', r.linked.map(l => l.name === l.tag ? l.name : `${l.name} → ${l.tag}`))}
    ${namesList('No profile here', r.unlinked)}
    ${namesList('Could be more than one profile', r.ambiguous.map(a => `${a.name} (${a.tags.join(' or ')})`))}
    ${namesList('Different names that match the same profile', r.shared.map(s => `${s.names.join(' and ')} → ${s.tag}`))}
    ${r.warnings.length ? `<details><summary>Numbers worth a look (${r.warnings.length})</summary><ul>${r.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></details>` : ''}
    ${r.unknowns.length ? `<details><summary>Notes written in the file (${r.unknowns.length})</summary><ul>${r.unknowns.map(u => `<li>${esc(u)}</li>`).join('')}</ul></details>` : ''}
    ${r.ok ? '<p><button data-past-import>Import this season</button></p>' : ''}
  </article>`;
}

async function checkPastFile(el, file) {
  const msg = $('#pastMsg', el), box = $('#pastReport', el);
  pastDoc = null;
  box.innerHTML = '';
  if (!file) return;
  try {
    setMsg(msg, 'Checking the file…');
    let doc;
    try {
      doc = JSON.parse(await file.text());
    } catch {
      throw new Error('That file is not valid JSON. It may have been cut short; ask for the export again as a downloaded file.');
    }
    const report = await api('/api/admin/past-seasons/preview', { method: 'POST', body: doc });
    pastDoc = doc;
    box.innerHTML = pastReport(report);
    setMsg(msg, report.ok ? 'File checked. Nothing is saved yet.' : '', '');
  } catch (err) {
    setMsg(msg, err.message, 'error');
  }
}

async function pastAction(el, t) {
  const msg = $('#pastMsg', el);
  try {
    if (t.closest('[data-past-import]')) {
      if (!pastDoc) return;
      t.closest('button').disabled = true;
      setMsg(msg, 'Importing…');
      const r = await api('/api/admin/past-seasons', { method: 'POST', body: pastDoc });
      pastDoc = null;
      pastNote = `${r.season} imported: ${r.counts.games} games, ${r.counts.lines} box score lines${r.counts.totals ? `, ${r.counts.totals} season lines` : ''}, ${r.linked.length} names matched to profiles.`;
      await store.refresh();
      return;
    }
    const relink = t.closest('[data-past-relink]');
    if (relink) {
      const r = await api(`/api/admin/past-seasons/${relink.dataset.pastRelink}/relink`, { method: 'POST' });
      pastNote = r.linked.length ? `Matched ${r.linked.length} more: ${r.linked.map(l => l.name).join(', ')}.` : 'No new matches. Add the old name as an alias on the player\'s profile, then try again.';
      await store.refresh();
      return;
    }
    const del = t.closest('[data-past-delete]');
    if (del && confirm(`Delete the past season "${del.dataset.name}"? Its games and stats are removed from this site. The current season is not affected.`)) {
      await api(`/api/admin/past-seasons/${del.dataset.pastDelete}`, { method: 'DELETE' });
      pastNote = 'Past season deleted.';
      await store.refresh();
    }
  } catch (err) {
    setMsg(msg, err.message, 'error');
  }
}
