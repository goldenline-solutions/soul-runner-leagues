// Player sign-up: the form on the Registration page for someone who wants to play (rules:
// src/signup.js). League choice, Discord tag, preferred positions, a few lines about themselves,
// the hours they can usually play, screenshots of their stats, and who sent them.
import { store, esc, api, $, $$, setMsg } from './core.js';

const POSITIONS = [['PG', 'Point guard'], ['SG', 'Shooting guard'], ['SF', 'Small forward'], ['PF', 'Power forward'], ['C', 'Center']];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first on screen; the saved week starts on Sunday
const MAX_IMAGES = 6;
const IMAGE_TARGET_BYTES = 420_000;       // the server takes 450 KB a screenshot
const hourLabel = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const browserTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

// What is on the form but not in an input: the weekly grid and the chosen screenshots.
const state = { weekly: Array(168).fill('0'), shots: [] };

export function signupForm(honey) {
  const here = browserTz();
  const zones = [...new Set([here, store.data.league_tz, ...(Intl.supportedValuesOf?.('timeZone') ?? [])].filter(Boolean))];
  const cell = (dow, h) => {
    const on = state.weekly[dow * 24 + h] === '1';
    return `<td><button type="button" class="av-cell${on ? ' on' : ''}" data-i="${dow * 24 + h}" aria-pressed="${on}" aria-label="${DAYS[dow]} ${hourLabel(h)}"></button></td>`;
  };
  return `<section class="registration-section signup"><h3>Your registration</h3>
    <p class="muted">Want to play this season? Fill this in, then join the league's Discord server if you are not in it yet.</p>
    <form class="registration-form" data-signup novalidate>
      <fieldset class="signup-block"><legend>1. Which league?</legend>
        <div class="league-choice">
          <label class="signup-league"><input type="radio" name="league" value="premier" required>
            <span class="signup-league-body"><span class="eyebrow">TOP DIVISION</span><strong>Premier League</strong>
              <span>The league's highest level of play, on a team picked by its owner or through the draft.</span>
              <span class="league-note"><b>Bigger time commitment.</b> 2 games each week, plus your team's practices. Owners count on you being there, so only choose this if your schedule is steady.</span></span></label>
          <label class="signup-league"><input type="radio" name="league" value="gleague" required>
            <span class="signup-league-body"><span class="eyebrow">DEVELOPMENT LEAGUE</span><strong>G-League</strong>
              <span>A lighter schedule and a good first season here. Play well and Premier League owners can draft you.</span>
              <span class="league-note"><b>Smaller time commitment.</b> Still a series most game weekends, with less expected outside of game time.</span></span></label>
        </div>
      </fieldset>

      <fieldset class="signup-block"><legend>2. About you</legend>
        <div class="registration-grid">
          <label>Discord username<input name="discordTag" maxlength="64" required autocomplete="off" placeholder="your Discord username" value="${esc(store.data.me.user?.name || '')}"></label>
          <fieldset class="pos-pick"><legend>Preferred positions <span class="muted">(choose every one you play)</span></legend>
            ${POSITIONS.map(([p, name]) => `<label title="${name}"><input type="checkbox" name="positions" value="${p}"><span>${p}</span></label>`).join('')}
          </fieldset>
          <label class="wide-field">A short blurb about yourself
            <textarea name="blurb" rows="4" maxlength="600" required placeholder="How long you have played, your play style, what you are looking for in a team…"></textarea>
            <span class="muted small" id="blurbCount">0 / 600</span></label>
          <label class="wide-field"><span>Who referred you, or how did you find the league? <span class="muted">(optional)</span></span>
            <input name="referral" maxlength="200" placeholder="A player's Discord tag, a stream, a friend…"></label>
        </div>
      </fieldset>

      <fieldset class="signup-block"><legend>3. When can you usually play?</legend>
        <p class="muted">Required. Mark every hour you can usually <em>start or be in</em> a game. Click a box, or drag across several. Teams use this to set game times.</p>
        <div class="av-tools">
          <label>Time zone <select name="tz">${zones.map(z => `<option${z === here ? ' selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
          <button type="button" class="btn-ghost btn-small" data-preset="evenings">Evenings, every day</button>
          <button type="button" class="btn-ghost btn-small" data-preset="weekend">Weekend evenings</button>
          <button type="button" class="btn-ghost btn-small" data-preset="clear">Clear</button>
          <span class="muted small" id="avCount" role="status"></span>
        </div>
        <div class="table-wrap av-wrap"><table class="av-grid">
          <thead><tr><th></th>${WEEK_ORDER.map(d => `<th scope="col">${DAYS[d].slice(0, 3)}</th>`).join('')}</tr></thead>
          <tbody>${Array.from({ length: 24 }, (_, h) => `<tr><th scope="row">${hourLabel(h)}</th>${WEEK_ORDER.map(d => cell(d, h)).join('')}</tr>`).join('')}</tbody>
        </table></div>
      </fieldset>

      <fieldset class="signup-block"><legend>4. Stats screenshots <span class="muted">(optional, up to ${MAX_IMAGES})</span></legend>
        <p class="muted">Your 2K Card stats page for each mode you play (Rec, City, Theater, Proving Grounds). The numbers on them show on your profile; only commissioners see the pictures.</p>
        <label class="shot-drop" id="shotDrop"><input type="file" id="shotInput" accept="image/png,image/jpeg,image/webp" multiple>
          <span><b>Choose pictures</b> or drop them here</span></label>
        <ul class="shot-list" id="shotList" aria-live="polite"></ul>
      </fieldset>

      ${honey}<button>Submit registration</button><p class="msg" role="status" aria-live="polite"></p>
    </form>
  </section>`;
}

// A picture as a JPEG data URL small enough for the server: scaled down, then squeezed harder
// until it fits.
export async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  for (const [side, quality] of [[1600, 0.82], [1400, 0.7], [1200, 0.6], [1000, 0.5], [800, 0.45]]) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg', quality));
    if (blob && blob.size <= IMAGE_TARGET_BYTES) {
      const data = await new Promise((done, fail) => {
        const reader = new FileReader();
        reader.onload = () => done(reader.result);
        reader.onerror = () => fail(reader.error);
        reader.readAsDataURL(blob);
      });
      return { name: file.name, data, url: URL.createObjectURL(blob) };
    }
  }
  throw new Error(`"${file.name}" could not be made small enough.`);
}

export function signupAfter(el) {
  const form = $('[data-signup]', el);
  if (!form) return;
  const msg = $('.msg', form), grid = $('.av-grid', form), list = $('#shotList', form);

  // ---- the weekly grid (the same marking as the Scheduling page) ----
  const count = () => {
    const n = state.weekly.filter(x => x === '1').length;
    $('#avCount', form).textContent = n ? `${n} hour${n === 1 ? '' : 's'} a week marked` : 'Nothing marked yet';
  };
  const set = (btn, on) => {
    state.weekly[Number(btn.dataset.i)] = on ? '1' : '0';
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    count();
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
  const repaint = () => {
    for (const btn of $$('.av-cell', form)) {
      const on = state.weekly[Number(btn.dataset.i)] === '1';
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    count();
  };
  $('.av-tools', form).onclick = e => {
    const preset = e.target.closest('[data-preset]')?.dataset.preset;
    if (!preset) return;
    if (preset === 'clear') state.weekly.fill('0');
    else for (const d of preset === 'weekend' ? [5, 6, 0] : [0, 1, 2, 3, 4, 5, 6]) for (let h = 19; h < 24; h++) state.weekly[d * 24 + h] = '1';
    repaint();
  };
  count();

  // ---- screenshots ----
  const drawShots = () => {
    list.innerHTML = state.shots.map((s, i) => `<li><img src="${esc(s.url)}" alt="Screenshot ${i + 1}: ${esc(s.name)}">
      <button type="button" class="btn-ghost btn-small" data-remove-shot="${i}" aria-label="Remove screenshot ${i + 1}">Remove</button></li>`).join('');
  };
  const addShots = async files => {
    const pictures = [...files].filter(f => /^image\/(png|jpeg|webp)$/.test(f.type));
    if (!pictures.length) return setMsg(msg, 'Choose PNG, JPG or WebP pictures.', 'error');
    setMsg(msg, 'Getting the pictures ready…');
    let skipped = 0;
    for (const file of pictures) {
      if (state.shots.length >= MAX_IMAGES) { skipped++; continue; }
      try { state.shots.push(await shrink(file)); } catch (err) { setMsg(msg, err.message, 'error'); return drawShots(); }
    }
    drawShots();
    setMsg(msg, skipped ? `Only ${MAX_IMAGES} screenshots fit: ${skipped} left out.` : '', skipped ? 'error' : '');
  };
  $('#shotInput', form).onchange = e => { addShots(e.target.files); e.target.value = ''; };
  const drop = $('#shotDrop', form);
  drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove('over'); addShots(e.dataTransfer.files); };
  list.onclick = e => {
    const remove = e.target.closest('[data-remove-shot]');
    if (!remove) return;
    const [gone] = state.shots.splice(Number(remove.dataset.removeShot), 1);
    URL.revokeObjectURL(gone.url);
    drawShots();
  };
  drawShots();

  form.blurb.oninput = () => { $('#blurbCount', form).textContent = `${form.blurb.value.length} / 600`; };

  // ---- sending it ----
  form.onsubmit = async e => {
    e.preventDefault();
    const positions = $$('[name="positions"]:checked', form).map(x => x.value);
    const league = form.league.value;
    // Checked here in the order the form reads, so the message points at the first thing missing.
    const problem = !league ? ['Choose the Premier League or the G-League.', form.league[0]]
      : !form.discordTag.value.trim() ? ['Enter your Discord username.', form.discordTag]
        : !positions.length ? ['Choose at least one position you prefer.', $('[name="positions"]', form)]
          : form.blurb.value.trim().length < 20 ? ['Tell us a little about yourself (a sentence or two).', form.blurb]
            : !state.weekly.includes('1') ? ['Mark the hours you can usually play in the grid.', $('.av-cell', form)]
              : null;
    if (problem) {
      setMsg(msg, problem[0], 'error');
      problem[1].focus();
      return;
    }
    const button = $('button:not([type])', form);
    button.disabled = true;
    $('.signup-next', form)?.remove();
    setMsg(msg, 'Sending…');
    try {
      const sent = await api('/api/register', {
        method: 'POST',
        body: {
          kind: 'signup', website: form.website.value, league, discordTag: form.discordTag.value, positions,
          blurb: form.blurb.value, referral: form.referral.value, tz: form.tz.value, weekly: state.weekly.join(''),
          images: state.shots.map(s => s.data),
        },
      });
      for (const s of state.shots) URL.revokeObjectURL(s.url);
      state.shots = [];
      state.weekly.fill('0');
      form.reset();
      repaint();
      drawShots();
      $('#blurbCount', form).textContent = '0 / 600';
      setMsg(msg, 'You are registered. What happens next:', 'ok');
      const steps = document.createElement('ol');
      steps.className = 'signup-next';
      const step = (...parts) => { const li = document.createElement('li'); li.append(...parts); steps.append(li); };
      if (sent.invite) {
        const a = document.createElement('a');
        a.href = sent.invite;
        a.target = '_blank';
        a.rel = 'noopener';
        a.className = 'promo-link';
        a.textContent = 'Join the Discord server →';
        step('Join the league\'s Discord server if you are not in it yet, so the league can reach you. ', a);
      } else step('Join the league\'s Discord server if you are not in it yet, so the league can reach you.');
      { const a = document.createElement('a'); a.href = '#registered'; a.textContent = 'Registered Players'; step('Your name is on the ', a, ' page now.'); }
      step('Log in with Discord on this site. Your hours are already saved as your availability, and your stats screenshots show on your profile.');
      msg.after(steps);
    } catch (err) {
      setMsg(msg, err.message, 'error');
    } finally {
      button.disabled = false;
    }
  };
}
