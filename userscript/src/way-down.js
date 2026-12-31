/*
 *  THE WAY DOWN TO A VERDICT
 *  The game's windows scroll, and what the tools say under their cards can
 *  be below what is seen. This is a small pill at the foot of what scrolls:
 *  the verdict in a few words, and an arrow down. It is there while what it
 *  is about is below the foot, and gone once that is in view or scrolled
 *  past. A press on it goes there at once; nothing scrolls by itself.
 *
 *    WayDown.boxOf(el)   what `el` is scrolled in, or null
 *    WayDown.make()      a pill, on no page yet: its element
 *    WayDown.set(pill, box, { text, scheme }, of, also)
 *                        puts it at the foot of `box`, saying `text` in a
 *                        scheme of GameLook's while `of` is below. A press
 *                        brings `also` into view, then `of`.
 *    WayDown.stands(pill, box)   whether it is where set() put it, and what
 *                        it is about is still on the page
 *    WayDown.remove(pill)
 *
 *  It stands between what scrolls and the window's buttons and takes no
 *  room there: it lies over the edge of both. All but the pill itself lets
 *  presses through.
 */
const WayDown = (() => {
  const ARROW = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" style="display:block"><path d="M12 4v15M5 12l7 7 7-7" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  // How far it hangs over the foot, in pixels, and how much of what it is about has to be in view: all of it, but for rounding.
  const OVER = 7, ALL = .99;
  // By pill: { of, also, box, watch (its IntersectionObserver) }.
  const about = new WeakMap();

  function boxOf(el) {
    for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) if (/auto|scroll/.test(getComputedStyle(up).overflowY)) return up;
    return null;
  }

  function make() {
    const pill = document.createElement('div'), press = document.createElement('button');
    pill.style.cssText = 'display:none;position:relative;z-index:6;flex:none;height:0;pointer-events:none;';
    press.setAttribute('type', 'button');
    // Not taken from what has the focus: the pill goes with the press.
    press.addEventListener('mousedown', e => e.preventDefault());
    press.addEventListener('click', () => {
      const { of, also } = about.get(pill);
      for (const el of [also, of]) el?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    });
    const says = document.createElement('span'), arrow = document.createElement('span');
    says.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;';
    arrow.style.cssText = 'flex:none;';
    arrow.innerHTML = ARROW;
    press.append(says, arrow);
    pill.append(press);
    return pill;
  }

  function set(pill, box, { text, scheme }, of, also = null) {
    const press = pill.firstElementChild, says = press.firstElementChild, was = about.get(pill);
    press.style.cssText = `${GameLook.badge(scheme, true)}position:absolute;left:50%;bottom:${-OVER}px;transform:translateX(-50%);max-width:100%;gap:4px;margin:0;padding:0 9px;border-radius:99px;`
      + 'font-family:inherit;font-size:.8125rem;line-height:18px;box-shadow:0 1px 8px 1px #000;pointer-events:auto;cursor:pointer;';
    if (says.textContent !== text) says.textContent = text;
    if (box.nextElementSibling !== pill) box.after(pill);
    if (was?.of === of && was.box === box) { was.also = also; return; }
    was?.watch.disconnect();
    // Far above the box counts as seen: what was scrolled past needs no way down. What was last known stands until the first answer.
    const watch = new IntersectionObserver(seen => { pill.style.display = seen.at(-1).intersectionRatio < ALL ? 'block' : 'none'; }, { root: box, rootMargin: '100000px 0px 0px 0px', threshold: [0, ALL] });
    about.set(pill, { of, also, box, watch });
    watch.observe(of);
  }

  const stands = (pill, box) => box.nextElementSibling === pill && !!about.get(pill)?.of.isConnected;

  function remove(pill) {
    about.get(pill)?.watch.disconnect();
    pill.remove();
  }

  return { boxOf, make, set, stands, remove };
})();
