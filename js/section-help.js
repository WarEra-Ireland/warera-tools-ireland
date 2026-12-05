// The label names the ⓘ button. With `text`, the label is shown as the button
// in its place. `className` adds classes to the wrapper, to place it.
function sectionHelp(label, content, { text = false, className = '' } = {}) {
  const trigger = text
    ? `<button type="button" class="section-help-trigger section-help-text" aria-expanded="false">${escapeHtml(label)}</button>`
    : `<button type="button" class="section-help-trigger" aria-expanded="false" aria-label="${escapeHtml(label)}"><span aria-hidden="true">ⓘ</span></button>`;
  return `<span class="section-help${className ? ` ${className}` : ''}">${trigger}<span class="section-help-content" role="tooltip" hidden>${content}</span></span>`;
}

function wireSectionHelp() {
  const view = document.body;
  let active = null;
  let pinned = false;
  let dismissed = null;
  let nextId = 0;
  let closeTimer;
  const close = () => {
    clearTimeout(closeTimer);
    if (!active) return;
    active.querySelector('.section-help-content').hidden = true;
    active.querySelector('button').setAttribute('aria-expanded', 'false');
    active = null;
    pinned = false;
  };
  const position = () => {
    if (!active) return;
    if (!active.isConnected) { close(); return; }
    const tip = active.querySelector('.section-help-content');
    const button = active.querySelector('button');
    if (!button.getClientRects().length) { close(); return; }
    const rect = button.getBoundingClientRect();
    const gap = 8;
    // Below the button, else above it. Too tall for either: beside it when
    // the window is wide enough, else on the side with more room, cut to fit
    // and scrolling inside. The button is never covered, so it can close it.
    tip.style.maxHeight = '';
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const roomBelow = innerHeight - rect.bottom - 2 * gap;
    const roomAbove = rect.top - 2 * gap;
    const besideTop = () => Math.max(gap, Math.min(rect.top, innerHeight - height - gap));
    let left = Math.max(gap, Math.min(rect.left, innerWidth - width - gap));
    let top;
    if (height <= roomBelow) top = rect.bottom + gap;
    else if (height <= roomAbove) top = rect.top - gap - height;
    else if (innerWidth - rect.right - 2 * gap >= width) { left = rect.right + gap; top = besideTop(); }
    else if (rect.left - 2 * gap >= width) { left = rect.left - gap - width; top = besideTop(); }
    else if (roomBelow >= roomAbove) { top = rect.bottom + gap; tip.style.maxHeight = `${roomBelow}px`; }
    else { top = gap; tip.style.maxHeight = `${roomAbove}px`; }
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };
  const show = wrapper => {
    clearTimeout(closeTimer);
    if (active === wrapper) return;
    close();
    active = wrapper;
    const tip = active.querySelector('.section-help-content');
    const button = active.querySelector('button');
    if (!tip.id) tip.id = `section-help-${++nextId}`;
    button.setAttribute('aria-describedby', tip.id);
    button.setAttribute('aria-expanded', 'true');
    tip.hidden = false;
    position();
  };
  view.addEventListener('pointerover', ev => {
    const wrapper = ev.target.closest('.section-help');
    if (wrapper) clearTimeout(closeTimer);
    if (wrapper && wrapper !== dismissed && ev.pointerType === 'mouse' && !pinned) show(wrapper);
  });
  view.addEventListener('pointerout', ev => {
    if (dismissed && !dismissed.contains(ev.relatedTarget)) dismissed = null;
    if (active && !pinned && !active.contains(ev.relatedTarget) && !active.contains(document.activeElement)) closeTimer = setTimeout(close, 150);
  });
  view.addEventListener('focusin', ev => {
    const wrapper = ev.target.closest('.section-help');
    if (wrapper && wrapper !== dismissed) show(wrapper);
  });
  view.addEventListener('focusout', ev => {
    dismissed = null;
    if (active && !active.contains(ev.relatedTarget)) close();
  });
  document.addEventListener('click', ev => {
    const button = ev.target.closest('.section-help-trigger');
    if (button && view.contains(button)) {
      dismissed = null;
      if (active === button.parentElement && pinned) close();
      else { show(button.parentElement); pinned = true; }
    } else if (active && !active.contains(ev.target)) close();
  });
  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') { dismissed = active; close(); }
  });
  window.addEventListener('resize', position);
  document.addEventListener('scroll', position, true);
  new MutationObserver(() => { if (active) position(); }).observe(view, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
}

wireSectionHelp();
