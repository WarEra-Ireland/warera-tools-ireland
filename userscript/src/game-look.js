/*
 *  THE GAME'S LOOK
 *  The colours, edges and type the game's own interface is drawn with, so
 *  that what the tools add to its page reads as part of it. The values are
 *  the game's default theme, as its stylesheet sets it: the game's own
 *  names for them change with every release, so they are written out here.
 *  The fonts are the exception. The game keeps them in properties with
 *  lasting names (--app-font-weight, --app-title-font and the like), which
 *  are used as they are and so follow the player's settings.
 *  Figures, dates and times are written the game's way too (Figures.GAME).
 */
const GameLook = (() => {
  Figures.use(Figures.GAME);

  // A colour scheme, as the game's badges and bars use one: its text, the
  // dark end of a flat badge and of an edged one, the edge, the edge under
  // the pointer where something is pressed in it, and a bar's fill.
  const SCHEMES = {
    green: { text: '#9FCCAA', flat: '#163520', deep: '#102616', edge: '#2A683E', lit: '#368651', bar: 'linear-gradient(45deg,#2A683E,#43935D)' },
    gray:  { text: '#ACC4C9', flat: '#203033', deep: '#172225', edge: '#405F65', lit: '#537B83', bar: 'linear-gradient(45deg,#293D41,#405F65)' },
    red:   { text: '#F6A7A4', flat: '#4C1B1C', deep: '#371313', edge: '#943437', bar: 'linear-gradient(45deg,#802D30,#A93B3F)' },
    amber: { text: '#D1BD97', flat: '#382B11', deep: '#382B11', edge: '#6E5521', bar: 'linear-gradient(45deg,#6E5521,#6E5521)' },
  };
  // The surfaces, from the page up, and the hairlines between them.
  const PAGE = '#0D1416', CARD = '#131C1E', FIELD = '#172225', EDGE = '#090E0F', LINE = '#293D41';
  const TEXT = '#B5CBCF', MUTED = '#7AA1A9';
  // The same by name, for what is drawn on the game's own page, where the properties below don't exist.
  const colour = { text: TEXT, muted: MUTED, card: CARD, field: FIELD, edge: EDGE };

  // The custom properties a stylesheet of the tools' starts from. A rarity
  // is coloured as the text of the scheme the game gives it.
  const vars = `--page:${PAGE};--card:${CARD};--field:${FIELD};--edge:${EDGE};--line:${LINE};
    --text:${TEXT};--muted:${MUTED};--faint:#4A6D74;--go:${SCHEMES.green.text};--bad:${SCHEMES.red.text};--warn:${SCHEMES.amber.text};--focus:${SCHEMES.green.lit};
    --tr-common:#ACC4C9;--tr-uncommon:#98CEB1;--tr-rare:#9EBFFF;--tr-epic:#C9AFFD;--tr-legendary:#C1C397;--tr-mythic:#F6A7A4;`;

  const weight = 'var(--app-font-weight,600)';
  const titleFont = 'font-family:var(--app-title-font,"Cascadia Mono",Consolas,Monaco,"Courier New",monospace);'
    + 'font-weight:var(--app-title-font-weight,600);letter-spacing:var(--app-title-tracking,normal);';
  // Text over a picture or a gradient carries the game's one-pixel shadow.
  const stroke = 'text-shadow:1px 1px 0 #000;';

  /**
   * The game's badge in a scheme, as declarations: edged like its "Equip."
   * badge, or flat. The size is its smallest.
   */
  function badge(scheme, edged = false) {
    const s = SCHEMES[scheme];
    return `display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;padding:0 4px;border-radius:2px;`
      + `font-weight:${weight};font-size:.75rem;line-height:14px;white-space:nowrap;color:${s.text};${stroke}`
      + (edged ? `background:linear-gradient(115deg,${s.deep},${PAGE});border:1px solid ${s.edge};border-bottom-width:2px;`
               : `background:linear-gradient(115deg,${s.flat},${CARD});`);
  }

  // A control to press: the edged badge's look at a button's size.
  const key = `background:linear-gradient(115deg,${SCHEMES.gray.deep},${PAGE});border:1px solid ${SCHEMES.gray.edge};border-bottom-width:2px;`
    + `border-radius:6px;color:${SCHEMES.gray.text};font-weight:${weight};${stroke}`;
  const keyLit = `border-color:${SCHEMES.gray.lit};`;

  const bar = (scheme) => SCHEMES[scheme].bar;

  // What the game stands a piece of gear on, by its rarity.
  const GROUNDS = { common: '#44555a', uncommon: '#276144', rare: '#254e92', epic: '#583582', legendary: '#89622a', mythic: '#943437' };
  const ground = (rarity) => GROUNDS[rarity] || GROUNDS.common;
  const WEAPONS = ['knife', 'gun', 'rifle', 'sniper', 'tank', 'jet'];
  /** The address of a piece of gear's picture, among the extension's own files. */
  function gearPicture(slot, code) {
    const file = `gear/${slot !== 'weapon' ? slot : WEAPONS.includes(code) ? code : 'gun'}.png`;
    return (globalThis.browser || globalThis.chrome)?.runtime?.getURL(file) ?? file;
  }

  /**
   * The marks a module keeps on the game's page, known by an attribute of
   * their own: put() one on an element, by its `key` there, made again only
   * when what it says (`sign`) has changed; clear() takes every one off the
   * page, and count() says how many there are.
   */
  function marks(attribute) {
    const all = () => document.querySelectorAll(`[${attribute}]`);
    return {
      put(host, key, sign, make) {
        let el = host.querySelector(`:scope > [${attribute}^="${key}|"]`);
        if (el?.getAttribute(attribute) === `${key}|${sign}`) return;
        el?.remove();
        el = make();
        el.setAttribute(attribute, `${key}|${sign}`);
        host.append(el);
      },
      clear() { for (const el of all()) el.remove(); },
      count: () => all().length,
    };
  }

  /**
   * The marks a module keeps on one of the game's windows, a dialog laid
   * over the page: put() and clear() as marks() has them; look() finds the
   * window, by `find` given each dialog open, which answers with what it
   * found there and a few words on it ([found, words]) or nothing when the
   * dialog is another; report() gives the last look and how many marks the
   * window carries, for the diagnostics.
   */
  function windowMarks(attribute, find) {
    const { put, clear, count } = marks(attribute);
    let last = 'not looked for';
    function look() {
      try {
        for (const dialog of document.querySelectorAll('[role="dialog"]')) {
          const found = find(dialog);
          if (!found) continue;
          last = `open: ${found[1]}`;
          return found[0];
        }
        last = 'not open';
      } catch (error) {
        last = `could not look: ${String(error?.message || error).slice(0, 120)}`;
      }
      return null;
    }
    return { put, clear, look, report: () => `${last} · ${count()} marks on it` };
  }

  /** A line of the tools' own under the cards of one of the game's windows, saying `text`. */
  function line(text = '') {
    const el = document.createElement('div');
    el.style.cssText = `margin-top:6px;pointer-events:none;font-size:.75rem;line-height:1.35;color:${MUTED};text-align:center;`;
    el.textContent = text;
    return el;
  }

  return { schemes: SCHEMES, colour, vars, titleFont, stroke, badge, key, keyLit, bar, ground, gearPicture, marks, windowMarks, line };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = GameLook;
