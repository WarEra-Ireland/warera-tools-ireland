/*
 *  PAGE SKETCH
 *  The game's page as an outline, for working out where a tool can sit on
 *  it: each element's tag, first classes and telling attributes, a line
 *  each, indented by depth. No text leaves the page as it is: letters are
 *  written as a, digits as 9, and ids are cut from addresses.
 *
 *  A page that shows items is sketched by its item tiles: which items are
 *  drawn, then one tile of each kind in full, with where each part sits in
 *  it, what holds the tile, and what the game's own components above it
 *  were given (property names, never values). Any other page is outlined
 *  whole, with siblings built alike folded into one line and their count.
 */
const PageSketch = (() => {
  // Lines in an outline at most, and classes named per element.
  const MAX_LINES = 320, TILE_LINES = 60, MAX_CLASSES = 3;
  const SKIPPED = new Set(['script', 'style', 'link', 'noscript', 'template']);
  // An item's picture: its address ends in the item's code.
  const ITEM_IMAGE = 'img[src*="/images/items"]';

  const mask = (text) => text.replace(/\p{L}/gu, 'a').replace(/\d/g, '9');
  const idless = (path) => path.replace(/[0-9a-f]{24}/gi, ':id');
  const address = (value) => {
    try {
      const url = new URL(value, location.href);
      return (url.origin === location.origin ? '' : url.host) + idless(url.pathname);
    } catch { return '?'; }
  };
  const codeOf = (img) => (img.getAttribute('src') || '').match(/\/([^/.?]+)\.\w+(?:\?.*)?$/)?.[1] || '?';

  // How a node is built, its texts aside: siblings built alike share it.
  function shape(node) {
    if (node.nodeType === 3) return node.textContent.trim() ? 't' : '';
    if (node.nodeType !== 1 || SKIPPED.has(node.localName) || node.id === 'irish-tools') return '';
    if (node.localName === 'svg') return 'svg';
    return `${node.localName}.${[...node.classList].join('.')}(${[...node.childNodes].map(shape).join('')})`;
  }

  function head(el) {
    const attrs = [];
    for (const { name, value } of el.attributes) {
      if (name === 'role' || name === 'type') attrs.push(`[${name}=${value}]`);
      else if (name === 'href' || name === 'src') attrs.push(`[${name}=${address(value)}]`);
      else if (['alt', 'title', 'placeholder', 'aria-label'].includes(name)) attrs.push(`[${name}=${mask(value).slice(0, 24)}]`);
      else if (name.startsWith('data-') || name.startsWith('aria-')) attrs.push(`[${name}]`);
    }
    const classes = [...el.classList];
    return el.localName + classes.slice(0, MAX_CLASSES).map(c => `.${c}`).join('') + (classes.length > MAX_CLASSES ? '…' : '') + attrs.join('');
  }

  // Where an element sits in `frame`, its size, and how it is positioned.
  function placed(el, frame) {
    const box = el.getBoundingClientRect(), position = getComputedStyle(el).position;
    const n = (x) => Math.round(x);
    return ` @${n(box.left - frame.left)},${n(box.top - frame.top)} ${n(box.width)}×${n(box.height)}${position === 'static' ? '' : ` ${position}`}`;
  }

  // The outline under `root`, `max` lines at most. With `frame` each element
  // carries where it sits in that box, and alike siblings are not folded.
  function outline(root, max, frame = null) {
    const lines = [], runs = [];
    const walk = (node, depth) => {
      const kids = [...node.childNodes].map(n => ({ n, built: shape(n) })).filter(k => k.built);
      for (let i = 0, j; i < kids.length && lines.length < max; i = j) {
        for (j = i + 1; !frame && j < kids.length && kids[j].built === kids[i].built;) j++;
        const { n } = kids[i], times = j - i > 1 ? ` ×${j - i}` : '', pad = '  '.repeat(depth);
        if (n.nodeType === 3) { lines.push(`${pad}"${mask(n.textContent.trim()).slice(0, 28)}"${times}`); continue; }
        lines.push(pad + head(n) + times + (frame ? placed(n, frame) : ''));
        if (j - i >= 6) runs.push({ n: j - i, el: n });
        if (n.localName !== 'svg') walk(n, depth + 1);
      }
    };
    walk(root, 0);
    if (lines.length >= max) lines.push('… (cut here)');
    return { lines, runs };
  }

  // What the components above an element were given, a line each (PageProbes' given).
  function given(el, known) {
    try { return PageProbes.read('given', el, null, [...known]).data; } catch (e) { return [`    not readable (${String(e.message).slice(0, 80)})`]; }
  }

  // An item's tile: the highest element around its picture that holds no
  // other item's picture.
  function tileOf(img) {
    let el = img;
    while (el.parentElement && el.parentElement !== document.body && el.parentElement.querySelectorAll(ITEM_IMAGE).length === 1) el = el.parentElement;
    return el;
  }

  // One tile in full: its parts and where they sit, what holds it, and the
  // components above its picture.
  function tile(label, img, known) {
    const el = tileOf(img), frame = el.getBoundingClientRect(), style = getComputedStyle(el);
    const holders = [];
    for (let up = el.parentElement, i = 0; up && up !== document.body && i < 4; up = up.parentElement, i++) {
      const s = getComputedStyle(up);
      holders.push(`    ${head(up)}: ${s.display}${s.gap !== 'normal' ? `, gap ${s.gap}` : ''}${s.overflowY !== 'visible' ? `, overflow ${s.overflowY}` : ''}, ${up.childElementCount} children, ${up.querySelectorAll(ITEM_IMAGE).length} item pictures`);
    }
    return ['', `${label}: ${codeOf(img)}`,
      `  ${head(el)} ${Math.round(frame.width)}×${Math.round(frame.height)} ${style.position}, overflow ${style.overflow}`,
      ...outline(el, TILE_LINES, frame).lines.map(line => `    ${line}`),
      '  held by, from the nearest:', ...holders,
      '  components above its picture:', ...given(img, known)];
  }

  /**
   * The sketch of the page, as text. `records` are the items the script
   * knows the player holds ({ _id, code, kind }): they pick the tiles shown
   * in full and say which components carry a known item.
   */
  function of({ records = [] } = {}) {
    const title = `Page sketch: ${idless(location.pathname)}`;
    const images = [...document.querySelectorAll(ITEM_IMAGE)].filter(img => !img.closest('[data-irish-mark]'));
    if (!images.length) {
      const { lines, runs } = outline(document.body, MAX_LINES);
      const longest = runs.sort((a, b) => b.n - a.n).slice(0, 3);
      return [title, ...lines, ...(longest.length ? ['', 'Components above the longest runs:'] : []),
        ...longest.flatMap(r => [`  ${head(r.el)} ×${r.n}`, ...given(r.el, new Set())])].join('\n');
    }
    const counts = new Map();
    for (const img of images) counts.set(codeOf(img), (counts.get(codeOf(img)) || 0) + 1);
    const known = new Set(records.map(r => r._id)), kindOf = new Map(records.map(r => [r.code, r.kind]));
    // The last of a kind on the page: what is worn or shown in a header comes before the inventory's own grid.
    const last = (test) => images.filter(img => test(codeOf(img))).pop();
    const samples = [['Scraps', last(c => c === 'scraps')], ['A case', last(c => /^case/i.test(c))],
                     ['A weapon', last(c => kindOf.get(c) === 'weapon')], ['A piece of equipment', last(c => kindOf.get(c) === 'equipment')]];
    return [title, `Item pictures: ${images.length} · ${[...counts].map(([code, n]) => n > 1 ? `${code} ×${n}` : code).join(', ')}`,
      ...samples.flatMap(([label, img]) => img ? tile(label, img, known) : ['', `${label}: none drawn`])].join('\n');
  }

  return { of };
})();
