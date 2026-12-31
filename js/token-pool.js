/*
 *  LEND A TOKEN  (#lend-token)
 *  The page where a player adds their game API token to the proxy's pool:
 *  who lends, how busy the pool was today, and an open seat with the token
 *  field. The Worker checks the token with the game and stores it; this page
 *  only posts it and draws the answer. What is shown and said for each
 *  answer is TokenPoolCore's.
 *
 *  The token lives in the field until the Worker has answered, and nowhere
 *  else: not in storage, the address or the console. The browser remembers
 *  the player's id (when the game named the owner), the token's last four
 *  characters and the day it was lent, so a later visit can mark the
 *  player's row. Changing whether the player is named means pasting the
 *  token again. Nothing here takes a token back: the player revokes it in
 *  War Era, and the pool drops it once the game stops accepting it.
 *
 *  The token is only posted to the tools' own Worker, or to one on this
 *  computer for local work. A ?proxy= naming any other server closes the
 *  seat, while the pool is still read from it.
 */
const TokenPoolPage = (() => {
  const Core = TokenPoolCore;
  const MARKER_KEY = 'warera:lent-token';
  const SETTINGS_URL = `${GAME_BASE}/user/settings`;
  const ICON = {
    ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    bad: '<path d="M6 6l12 12M18 6L6 18"/>',
    warn: '<path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.2v.1"/>',
  };

  const $ = id => document.getElementById(id);
  const $title = $('tp-title'), $status = $('tp-status');
  const $load = $('tp-load'), $loadLabel = $('tp-load-label'), $loadValue = $('tp-load-value');
  const $meter = $('tp-meter'), $loadNote = $('tp-load-note');
  const $roster = $('tp-roster'), $seat = $('tp-seat'), $result = $('tp-result');
  const $seatMark = $('tp-seat-mark'), $seatTitle = $('tp-seat-title'), $seatSub = $('tp-seat-sub');
  const $form = $('tp-form'), $field = $('tp-field'), $token = $('tp-token'), $fieldNote = $('tp-token-note');
  const $paste = $('tp-paste'), $show = $('tp-show'), $submit = $('tp-submit'), $cancel = $('tp-cancel');
  const $listed = $('tp-listed'), $hint = $('tp-hint');
  const setStatus = makeStatus($status);

  // The Worker this page talks to, when a token must not be sent to it (see
  // TokenPoolCore.sendsTokensTo). The pool is still read from it.
  const elsewhere = Core.sendsTokensTo(WORKER_BASE, WORKER_PROD) ? null : WORKER_BASE;

  /*
   *  pool      the last GET /pool answer, null until one arrives
   *  poolDown  why there is none: 'not_configured', or anything else for a
   *            pool that could not be read just now
   *  mine      what is known of the player's own token: { userId, tail,
   *            since } from storage (no userId for a token the game named
   *            nobody for), { username, premium } once the player is known,
   *            { listed, answered, lentNow } after an answer this visit
   *  mode      what the seat's form does: 'lend', or 'change' (a lender
   *            pastes again, to be named or not, or to swap tokens)
   */
  let pool = null, poolDown = null, mine = null, mode = 'lend';
  let busy = false, loads = 0, started = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  // --- What the browser remembers ---

  function remembered() {
    try { return Core.readMarker(localStorage.getItem(MARKER_KEY)); } catch { return null; }
  }
  function remember(userId, tail, since) {
    const marker = Core.marker(userId, tail, since);
    if (!marker) return;
    try { localStorage.setItem(MARKER_KEY, JSON.stringify(marker)); } catch { /* storage off */ }
  }
  function forget() {
    try { localStorage.removeItem(MARKER_KEY); } catch { /* storage off */ }
  }

  // --- The Worker ---

  /*
   *  One request to the Worker's pool routes: { ok, data } or { ok: false,
   *  code, info, retryAfter }. Nothing is logged: a failed request's body is
   *  the token.
   */
  async function call(path, body, { fresh = false } = {}) {
    let res;
    try {
      res = await fetch(`${WORKER_BASE}${path}`, body === undefined
        ? { cache: fresh ? 'reload' : 'default' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch {
      return { ok: false, code: 'unreachable' };
    }
    const data = await res.json().catch(() => null);
    if (res.ok && data) return { ok: true, data };
    const error = data?.error;
    const code = typeof error === 'string' ? (error === 'origin not allowed' ? 'origin' : 'unknown') : error?.code || 'unknown';
    return { ok: false, code, info: error, retryAfter: Number(res.headers.get('Retry-After')) || null };
  }

  // The remembered player's current name and Premium, for finding their row.
  async function identify() {
    if (!mine?.userId || mine.username != null || mine.asked) return;
    mine.asked = true;
    const whose = mine;
    try {
      const user = await trpc('user.getUserLite', { userId: whose.userId });
      if (typeof user?.username === 'string' && user.username) {
        whose.username = user.username;
        whose.premium = Boolean(user.infos?.isPremium);
      }
    } catch { /* the row is then drawn apart from the list */ }
  }

  /*
   *  Reads the pool and draws it. `fresh` skips the browser's cached answer,
   *  after a lend. Only the latest read draws.
   */
  async function refresh({ fresh = false } = {}) {
    const turn = ++loads;
    const [out] = await Promise.all([call('/pool', undefined, { fresh }), identify()]);
    if (turn !== loads) return;
    if (out.ok && Array.isArray(out.data.roster)) {
      pool = out.data;
      poolDown = null;
    } else {
      pool = null;
      poolDown = out.code || 'unknown';
    }
    render();
  }

  // --- Drawing ---

  function avatar(username) {
    if (username == null) return el('span', 'tp-avatar tp-avatar-empty', '·');
    const { letters, hue } = Core.badge(username);
    const node = el('span', 'tp-avatar', letters);
    node.style.setProperty('--tp-hue', hue);
    return node;
  }

  function tag(kind, text) { return el('span', `tp-tag tp-tag-${kind}`, text); }

  function actionButton(act, label, className) {
    const button = el('button', className, label);
    button.type = 'button';
    button.dataset.act = act;
    return button;
  }

  // What a lender can do with their row: Change opens the seat's form.
  function rowActions() {
    const actions = el('div', 'tp-row-actions');
    const change = actionButton('change', 'Change', 'tp-quiet');
    change.setAttribute('aria-label', 'Change my token or whether I am named');
    actions.append(change);
    actions.hidden = mode !== 'lend' || Boolean(elsewhere);
    return actions;
  }

  function rosterRow(entry, own) {
    const row = el('li', `tp-row${entry.username == null ? ' tp-anon' : ''}${own ? ' tp-mine' : ''}`);
    const mark = avatar(entry.username);
    mark.setAttribute('aria-hidden', 'true');
    const who = el('div', 'tp-who');
    const name = el('div', 'tp-name', entry.username ?? 'A player who stays unnamed');
    if (own) name.append(' ', tag('you', 'You'));
    if (entry.premium) name.append(' ', tag('premium', 'Premium'));
    const since = el('div', 'tp-since', Core.sinceText(entry.since));
    if (own) since.append(' · token ', el('span', 'tp-mono', `wae_…${mine.tail}`));
    who.append(name, since);
    row.append(mark, who);
    if (own && entry.username != null) row.dataset.named = '1';
    if (own) row.append(rowActions());
    return row;
  }

  // The player's row when the roster can't say which entry is theirs.
  function apartRow() {
    const row = el('li', 'tp-row tp-mine');
    const mark = el('span', 'tp-avatar tp-avatar-empty', '✓');
    mark.setAttribute('aria-hidden', 'true');
    const who = el('div', 'tp-who');
    const name = el('div', 'tp-name', 'Your token');
    name.append(' ', tag('you', 'You'));
    const since = el('div', 'tp-since', pool ? 'counted in the list above · ' : '');
    since.append(el('span', 'tp-mono', `wae_…${mine.tail}`));
    who.append(name, since);
    row.append(mark, who, rowActions());
    return row;
  }

  function renderLoad(shown) {
    $load.hidden = !shown;
    if (!shown) return;
    const load = Core.load(shown, { lentNow: Boolean(mine?.lentNow) });
    // The minute is said in UTC, like the day it is the busiest of.
    const time = /T(\d\d:\d\d)/.exec(load.minute ?? '')?.[1];
    $loadLabel.textContent = time ? `Busiest minute today, at ${time} UTC` : 'Busiest minute today';
    $loadValue.textContent = load.value;
    $meter.hidden = load.percent == null;
    if (load.percent != null) {
      $meter.dataset.level = load.level;
      $meter.setAttribute('aria-valuenow', load.percent);
      $meter.setAttribute('aria-valuetext', `${load.percent} percent of the limit`);
      // A minute far below the limit still shows a sliver.
      $meter.firstElementChild.style.width = load.minute ? `max(${load.percent}%, 4px)` : '0';
    }
    $loadNote.textContent = `${load.note}${load.note ? ' ' : ''}The day is counted in UTC.`;
  }

  function renderSeat() {
    if (elsewhere) {
      // Shown whatever the pool says, so the reason is on the page.
      $seat.hidden = false;
      $cancel.hidden = $hint.hidden = true;
      $seatMark.textContent = '×';
      $seatTitle.textContent = "This seat can't be used here";
      $seatSub.textContent = `This link sends the tools' requests to ${elsewhere}. A token is only sent to the tools' own Worker, so none can be lent here. Use the tools at https://we.hawtre.net to lend one.`;
      return;
    }
    const changing = mode === 'change';
    // Closed while there is nowhere to lend to, and while the player's row fills it.
    $seat.hidden = poolDown === 'not_configured' || (Boolean(mine) && mode === 'lend');
    $cancel.hidden = !changing;
    $seatMark.textContent = changing ? '↻' : '+';
    $seatTitle.textContent = changing ? 'Change your token' : 'This seat is open';
    // A named player's new token takes the old one's place. One the game
    // named nobody for can't be matched to a new one, which joins the pool
    // beside it until the daily check names them both.
    $seatSub.textContent = !changing ? 'Paste your War Era API token to take it.'
      : mine.userId ? `Paste the token ending in ${mine.tail}, or a new one to take its place, and choose whether you're named.`
      : `Paste the token ending in ${mine.tail} to change whether you're named. A new token joins the pool beside it, until you revoke the old one in War Era. Once War Era names you (after you hire an employee), the pool keeps one token per player.`;
    if (!busy) $submit.textContent = submitLabel();
  }

  function submitLabel() {
    return mode === 'change' ? 'Save' : 'Add my token';
  }

  function settingsLink() {
    const link = el('a', '', 'Open War Era settings');
    link.href = SETTINGS_URL;
    link.target = '_blank';
    link.rel = 'noopener';
    return link;
  }

  function render() {
    let shown = pool, at = -1;
    if (pool && mine) {
      const placed = Core.seat(pool, mine);
      if (placed.gone) {
        // The game stopped accepting it: revoked or regenerated.
        const { tail } = mine;
        forget();
        mine = null;
        mode = 'lend';
        say('warn', 'The token you lent is no longer in the pool',
          `War Era stopped accepting the one ending in ${tail}, as it does once a token is revoked or regenerated. This seat is open again.`, [], { focus: false });
      } else {
        shown = placed.pool;
        at = placed.at;
      }
    }

    $title.textContent = shown ? Core.headline(shown) : 'Players keep these tools fast';
    renderLoad(shown);
    setStatus(poolDown === 'not_configured' ? "Lending a token isn't set up on this copy of the tools."
      : poolDown ? `The list of players who lend couldn't be loaded just now.${elsewhere ? '' : ' You can still lend a token.'}` : '');

    $roster.querySelectorAll('.tp-row').forEach(row => row.remove());
    const rows = (shown?.roster ?? []).map((entry, i) => rosterRow(entry, i === at));
    if (mine && at < 0) rows.push(apartRow());
    $seat.before(...rows);
    renderSeat();
    $roster.hidden = $seat.hidden && !rows.length;
  }

  // --- Messages ---

  /*
   *  The answer under the list: a title, a line of text and, where there is
   *  a choice to make, buttons. Focus moves to it, so a keyboard or screen
   *  reader user lands on the outcome; not for one found on arriving.
   */
  function say(tone, title, text, actions = [], { focus = true } = {}) {
    const box = el('div', `tp-msg tp-msg-${tone}`);
    box.setAttribute('role', tone === 'ok' ? 'status' : 'alert');
    box.tabIndex = -1;
    box.insertAdjacentHTML('afterbegin',
      `<svg class="tp-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[tone]}</svg>`);
    const body = el('div');
    body.append(el('strong', '', title), el('p', '', text));
    if (actions.length) {
      const row = el('div', 'tp-msg-actions');
      row.append(...actions);
      body.append(row);
    }
    box.append(body);
    $result.replaceChildren(box);
    if (focus) box.focus();
  }

  function sayProblem(code, details) {
    const problem = Core.problem(code, details);
    if (problem.field) return fieldNote(problem.text, true);
    const text = code === 'origin' || code === 'site_only' ? DATA_MESSAGES.originNotAllowed() : problem.text;
    say(problem.tone, problem.title, text, problem.settings ? [settingsLink()] : []);
  }

  function clearResult() { $result.replaceChildren(); }

  // The line under the field: a complaint about what was pasted, or a tip.
  function fieldNote(text, isError = false) {
    $fieldNote.textContent = text || '';
    $fieldNote.hidden = !text;
    $fieldNote.classList.toggle('tp-field-error', Boolean(text) && isError);
    $field.classList.toggle('tp-bad', Boolean(text) && isError);
    if (text && isError) $token.setAttribute('aria-invalid', 'true');
    else $token.removeAttribute('aria-invalid');
    if (text && isError) $token.focus();
  }

  // --- The form ---

  // The form's controls: off while a check runs, and for good where a token
  // can't be sent.
  function disableForm(on) {
    $token.disabled = $paste.disabled = $show.disabled = $submit.disabled = $cancel.disabled = $listed.disabled = on || Boolean(elsewhere);
  }

  function setBusy(on, label) {
    busy = on;
    disableForm(on);
    $form.setAttribute('aria-busy', String(on));
    if (on) {
      $submit.replaceChildren(el('span', 'tp-spin'), label);
      const line = el('p', 'tp-checking', 'Checking the token with War Era. Nothing is saved until it answers.');
      line.setAttribute('role', 'status');
      $result.replaceChildren(line);
    } else {
      $submit.textContent = submitLabel();
    }
  }

  function setMasked(masked) {
    $token.toggleAttribute('data-masked', masked);
    $show.setAttribute('aria-pressed', String(!masked));
  }

  // The pasted token is dropped as soon as it has served, and being named
  // goes back to off.
  function emptyForm() {
    $token.value = '';
    $listed.checked = false;
    setMasked(true);
    fieldNote('');
  }

  // The Worker's lend answer, kept as the player's own row. `player` is null
  // for a token the game named nobody for.
  function takeAnswer(answer, lentNow) {
    mine = {
      userId: answer.player?.userId ?? null, tail: answer.token.tail,
      username: answer.player?.username ?? null, premium: Boolean(answer.player?.premium),
      since: String(answer.token.addedAt).slice(0, 10),
      listed: typeof answer.listed === 'boolean' ? answer.listed : null,
      lentNow, answered: true, asked: true,
    };
    remember(mine.userId, mine.tail, mine.since);
  }

  async function lend() {
    if (busy || elsewhere) return;
    const token = $token.value.trim();
    const slip = Core.tokenProblem(token);
    if (slip) return fieldNote(slip, true);
    fieldNote('');
    setBusy(true, 'Checking with War Era…');
    // A lender changing their row says whether to be named either way. On
    // the open seat only a ticked box says anything: left off, a row that is
    // already stored keeps its choice.
    const changing = mode === 'change';
    const listed = changing || $listed.checked ? $listed.checked : undefined;
    const out = await call('/pool/tokens', { token, listed });

    if (!out.ok) {
      setBusy(false);
      clearResult();
      render();
      return sayProblem(out.code, { retryAfter: out.retryAfter });
    }

    const answer = out.data;
    mode = 'lend';
    emptyForm();
    takeAnswer(answer, answer.status === 'added');
    await refresh({ fresh: true });
    setBusy(false);
    const name = answer.player?.username;
    const named = !name
      ? `War Era doesn't say whose this token is (it names an owner only through their employees), so you're counted without a name${answer.listed ? ' until it does' : ''}.`
      : answer.listed ? `Your name, ${name}, is shown on the list.` : "You're counted without being named.";
    const thanks = name ? `Thank you, ${name}.` : 'Thank you.';
    if (answer.status === 'unchanged') {
      say('ok', changing ? 'Saved' : 'This token is already in the pool', named);
    } else if (answer.status === 'replaced') {
      say('ok', `Replaced. ${thanks}`,
        `The new token will be in use within a minute, and the old one is deleted from the pool, which keeps one token per player. ${named} Revoke the old one in War Era if nothing else uses it.`);
    } else {
      say('ok', `Added. ${thanks}`,
        `Your token will be in use within a minute. ${named} To take it back, revoke it in War Era under Settings, then API Tokens.`);
    }
  }

  // A lender's Change: the seat opens again with the form.
  function openSeat(named) {
    if (elsewhere) return;
    mode = 'change';
    clearResult();
    emptyForm();
    $listed.checked = named;
    render();
    $token.focus();
  }

  function closeSeat() {
    mode = 'lend';
    clearResult();
    emptyForm();
    render();
    $roster.querySelector('[data-act="change"]')?.focus();
  }

  // --- Wiring ---

  $form.addEventListener('submit', e => {
    e.preventDefault();
    lend();
  });
  $token.addEventListener('input', () => {
    if (!$fieldNote.hidden) fieldNote('');
    if (!busy) clearResult();
  });
  $show.addEventListener('click', () => {
    setMasked(!$token.hasAttribute('data-masked'));
    $token.focus();
  });
  $paste.addEventListener('click', async () => {
    let text = '';
    try { text = (await navigator.clipboard.readText()).trim(); } catch { /* not allowed */ }
    if (text) {
      $token.value = text;
      fieldNote('');
      clearResult();
    } else {
      fieldNote("The browser didn't hand over the clipboard. Paste into the field instead (Ctrl+V, or press and hold).");
    }
    $token.focus();
  });
  if (!navigator.clipboard?.readText) $paste.hidden = true;
  disableForm(false);
  $cancel.addEventListener('click', closeSeat);
  $roster.addEventListener('click', e => {
    const button = e.target.closest('[data-act]');
    if (button) openSeat(button.closest('.tp-row').dataset.named === '1');
  });

  return {
    // Runs on every visit to the page: the pool is read again each time, and
    // a token being typed is left alone.
    activate() {
      if (!started) {
        started = true;
        const marker = remembered();
        if (marker) mine = { ...marker };
        render();
      } else if (!busy) {
        // An answer counts only for the visit it was given on: from now on
        // the pool's own list says whether the token is still there, as it
        // does after a reload. What the marker remembers stays.
        clearResult();
        if (mine) {
          delete mine.answered;
          delete mine.lentNow;
        }
      }
      // The footer's link sits below the page it opens.
      if (document.activeElement?.classList.contains('footer-lend')) $title.focus();
      refresh();
    },
  };
})();
