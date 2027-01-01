/*
 *  PILL CHECK
 *  Asks before a player on a war build hits in a battle with no pill taken,
 *  so that a forgotten one costs no damage. The press on Attack or Defend is
 *  held back from the game and a note by the button says what the pill would
 *  give; the player takes one, or says to fight without and presses again.
 *  The note presses nothing itself.
 *
 *  Nothing is asked:
 *    - once the player has turned it off, in the note or by the switch in the
 *      drawer, which turns it on again;
 *    - on any other build than one for war (skillBuild): an economy or a
 *      mixed one, or too few points spent to tell;
 *    - while a pill's buff or its debuff runs, as no other can be taken;
 *    - for an hour after the last hit without one, once the player said so:
 *      a fight goes on undisturbed, and the next one is asked about again;
 *    - on a button that wouldn't hit (the other side is picked, the player is
 *      in the wrong region), where the press does something else;
 *    - until the game has loaded the player on this page, and for a player the
 *      tools aren't for.
 *
 *  The game hits as the button is pressed, not once it is let go, and on Space
 *  and Enter: so those are what is held back. A finger may be on the button
 *  only to scroll the page, so the note then waits until it is lifted in place.
 */
const PillCheck = (() => {
  const { HOUR, pillOf } = DamageRules;
  const BUTTONS = '[id="attacker-hit-button"],[id="defender-hit-button"]';
  // How far a finger may wander, in pixels, and still have pressed the button: as the game has it.
  const SLOP = 10;
  // The time of the last hit without a pill is kept no more often than this.
  const KEEP = 60_000;
  // How long the note says where to turn the check on again, once turned off there.
  const TELL = 8000;
  const CSS = `
    .pc { position: fixed; z-index: 2; width: min(280px, calc(100vw - 16px)); padding: 10px 12px; background: var(--page); border-radius: 8px; outline: none;
      box-shadow: 0 0 0 1px ${GameLook.schemes.amber.edge}, 0 4px 18px rgb(0 0 0 / .7); }
    .pc[hidden] { display: none; }
    .pc b { display: flex; align-items: center; gap: 6px; color: var(--warn); ${GameLook.stroke} }
    .pc p { margin: 6px 0 8px; }
    .pc .key { width: 100%; min-height: 34px; padding: 0 9px; }
    .pc small { display: block; margin-top: 6px; font-size: .75rem; color: var(--muted); }
    .pc .never { display: block; min-height: 32px; margin: 2px 0 -6px; padding: 0; background: none; border: 0; font-size: .75rem; color: var(--muted); text-decoration: underline; }
    .pc .never:hover { color: var(--text); }
    .pc[data-off] > :not(.off), .pc:not([data-off]) > .off { display: none; }
  `;
  let note = null, says = null, by = null, keyed = false, touch = null, asked = 0, telling = null;

  GameData.want('gameConfig.getGameConfig');

  const pill = () => { const config = GameData.get('gameConfig.getGameConfig'); return config?.items ? pillOf(config) : null; };
  const keptAs = () => `pill-check:${Player.me()._id}`, offAs = () => `pill-check-off:${Player.me()._id}`;

  // The switch in the drawer. Turned on, it asks at the next hit, whatever was let through before.
  const setting = {
    name: 'pill-check', title: 'Pill check', about: 'before a war build attacks',
    on: () => Player.me() ? !Bridge.get(offAs(), false) : null,
    set(on) {
      if (!Player.me()) return;
      Bridge.set(offAs(), !on);
      if (on) Bridge.set(keptAs(), 0);
    },
  };

  // Whether a pill could be taken now. The game says when the debuff ends only once it has loaded the player after the buff's end:
  // until then the debuff is known to follow it.
  function free(now) {
    const { buffEnd, debuffEnd } = Player.effects();
    return !(debuffEnd > now) && !(buffEnd && now < buffEnd + (pill()?.debuffDurationHours ?? 24) * HOUR);
  }
  // By the skills as the game has them now, so a respec counts at once.
  const build = () => skillBuild(Player.me()?.skills).kind;
  const due = () => Player.gate().ok === true && !Player.fromBefore() && setting.on() && build() === 'combat' && free(Date.now());

  // Whether the game would hit on a press of the button. One that can't be read is taken to.
  function hits(button) {
    try {
      const { data, els } = PageProbes.read('hitButtons', document, BUTTONS);
      return !data.find(b => els[b.at] === button)?.off;
    } catch { return true; }
  }

  // Whether a press is to be held back. One let through without a pill puts off the next question.
  function holds(button) {
    if (!due() || !hits(button)) return false;
    const now = Date.now(), last = Bridge.get(keptAs(), 0);
    if (!(now - last < HOUR)) return true;
    if (now - last > KEEP) Bridge.set(keptAs(), now);
    return false;
  }

  // --- The note ---

  function words() {
    const p = pill(), basics = Player.inventory()?.items.basics, held = basics && (basics.cocain || 0);
    return [p && `It gives +${Figures.num(p.percentAttack)}% attack for ${Figures.num(p.buffDurationHours)} h.`,
      basics && (held ? `You have ${Figures.num(held)}.` : 'You have none.'), `${held === 0 ? 'Buy' : 'Take'} it with the game's Eat button.`].filter(Boolean).join(' ');
  }

  // Above the button, clear of the finger that may press it again, or below it where there is no room.
  function place() {
    const box = by.getBoundingClientRect(), room = box.top - note.offsetHeight - 10;
    note.style.left = `${Math.max(8, Math.min(box.left + (box.width - note.offsetWidth) / 2, innerWidth - note.offsetWidth - 8))}px`;
    note.style.top = `${room >= 8 ? room : box.bottom + 14}px`;
  }

  function open(button, key) {
    by = button;
    keyed = key;
    asked++;
    says.textContent = words();
    tell(false);
    note.hidden = false;
    place();
    // On the note and not on its button, which a key held down would press.
    if (key) note.focus({ preventScroll: true });
  }

  // Whether the note says that the check is off, and where to turn it on, in place of the question.
  function tell(off) {
    clearTimeout(telling);
    telling = off ? setTimeout(close, TELL) : null;
    note.toggleAttribute('data-off', off);
  }

  function never() {
    setting.set(false);
    Dock.flick();
    tell(true);
    if (keyed) note.focus({ preventScroll: true });
    place();
  }

  function hide() {
    by = null;
    note.hidden = true;
    tell(false);
  }

  function close() {
    if (!by) return;
    const button = by;
    hide();
    if (keyed && button.isConnected) (button.querySelector('button') || button).focus({ preventScroll: true });
  }

  // While the note is open: the button drawn anew, gone, or a pill taken.
  function follow() {
    if (!by) return;
    if (!by.isConnected) by = document.getElementById(by.id);
    if (!by || !(telling || due())) hide(); else place();
  }

  // --- The presses ---

  const buttonOf = e => e.target?.closest?.(BUTTONS) ?? null;

  function press(e) {
    const button = buttonOf(e);
    touch = null;
    if (!button) { if (by && !Dock.holds(e.target)) close(); return; }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!holds(button)) { if (telling) close(); return; }
    e.stopPropagation();
    if (e.pointerType === 'mouse') open(button, false);
    else touch = { id: e.pointerId, x: e.clientX, y: e.clientY, button };
  }

  function lift(e) {
    if (touch?.id !== e.pointerId) return;
    const { button, x, y } = touch;
    touch = null;
    if (e.type === 'pointerup' && Math.hypot(e.clientX - x, e.clientY - y) <= SLOP) open(button, false);
  }

  function key(e) {
    if (e.key === 'Escape' && by) return close();
    if (e.key !== ' ' && e.key !== 'Enter') return;
    const button = buttonOf(e);
    if (!button || !holds(button)) return;
    e.stopPropagation();
    e.preventDefault();
    if (!e.repeat) open(button, true);
  }

  /** Starts asking. After Dock.mount(). */
  function mount() {
    const make = (tag, text = '') => { const el = document.createElement(tag); el.textContent = text; return el; };
    const head = make('b'), without = make('button', 'Fight without it'), off = make('button', 'Don\'t ask again');
    head.append(ReadingMarks.icon('red'), 'You haven\'t taken a pill');
    says = make('p');
    without.type = 'button';
    without.className = 'key';
    without.onclick = () => { Bridge.set(keptAs(), Date.now()); close(); };
    off.type = 'button';
    off.className = 'never';
    off.onclick = never;
    const told = make('div'), title = make('b', 'Pill check is off');
    told.className = 'off';
    told.setAttribute('role', 'status');
    told.append(title, make('p', 'To turn it on again, open the tools with the flag and look under the list of tools.'));
    note = make('div');
    note.className = 'pc';
    note.hidden = true;
    note.tabIndex = -1;
    note.setAttribute('role', 'alertdialog');
    note.setAttribute('aria-label', 'No pill taken');
    note.append(head, says, without, make('small', 'Then press the game\'s button again. You are asked again after an hour without a hit.'), off, told);
    Dock.over(note, CSS);
    // On the document, on the way down: before the game, which listens further in, and beside the tools' own.
    document.addEventListener('pointerdown', press, true);
    for (const end of ['pointerup', 'pointercancel']) document.addEventListener(end, lift, true);
    document.addEventListener('keydown', key, true);
    document.addEventListener('scroll', follow, { capture: true, passive: true });
    addEventListener('resize', follow, { passive: true });
    PAGE_LINK.onUpdate(follow);
    GameData.onChange(names => { if (names.includes('user.getMe')) { follow(); Dock.flick(); } });
  }

  /** In a few words, for the diagnostics. */
  function report() {
    const there = document.querySelectorAll(BUTTONS).length;
    if (!Player.me()) return 'no player yet';
    const last = Bridge.get(keptAs(), 0), now = Date.now();
    return `${setting.on() ? '' : 'turned OFF · '}${there} buttons to hit with on this page · ${Player.fromBefore() ? 'the player not loaded on this page: not asking' : build() !== 'combat' ? `not a war build (${build()}): not asking` : free(now) ? 'no pill running' : 'a pill or its debuff running'}`
      + ` · asked ${asked}× here${now - last < HOUR ? ` · fighting without one since ${Math.round((now - last) / 60_000)} min ago or before` : ''}`;
  }

  return { mount, report, setting };
})();
