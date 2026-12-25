/*
 *  THE GAME'S LOOK
 *  The colours, edges and type the game's own interface is drawn with, so
 *  that what the tools add to its page reads as part of it. The values are
 *  the game's default theme, as its stylesheet sets it: the game's own
 *  names for them change with every release, so they are written out here.
 *  The fonts are the exception. The game keeps them in properties with
 *  lasting names (--app-font-weight, --app-title-font and the like), which
 *  are used as they are and so follow the player's settings.
 */
const GameLook = (() => {
  // A colour scheme, as the game's badges and bars use one: its text, the
  // dark end of a flat badge and of an edged one, the edge, the edge under
  // the pointer, and a bar's fill.
  const SCHEMES = {
    green: { text: '#9FCCAA', flat: '#163520', deep: '#102616', edge: '#2A683E', lit: '#368651', bar: 'linear-gradient(45deg,#2A683E,#43935D)' },
    gray:  { text: '#ACC4C9', flat: '#203033', deep: '#172225', edge: '#405F65', lit: '#537B83', bar: 'linear-gradient(45deg,#293D41,#405F65)' },
    red:   { text: '#F6A7A4', flat: '#4C1B1C', deep: '#371313', edge: '#943437', lit: '#BE4347', bar: 'linear-gradient(45deg,#802D30,#A93B3F)' },
    amber: { text: '#D1BD97', flat: '#382B11', deep: '#382B11', edge: '#6E5521', lit: '#6E5521', bar: 'linear-gradient(45deg,#6E5521,#6E5521)' },
  };
  // The surfaces, from the page up, and the hairlines between them.
  const PAGE = '#0D1416', CARD = '#131C1E', FIELD = '#172225', EDGE = '#090E0F', LINE = '#293D41';

  // The custom properties a stylesheet of the tools' starts from. A rarity
  // is coloured as the text of the scheme the game gives it.
  const vars = `--page:${PAGE};--card:${CARD};--field:${FIELD};--edge:${EDGE};--line:${LINE};
    --text:#B5CBCF;--muted:#7AA1A9;--faint:#4A6D74;--go:${SCHEMES.green.text};--bad:${SCHEMES.red.text};--warn:${SCHEMES.amber.text};--focus:${SCHEMES.green.lit};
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

  /** A scheme's bright line, to mark something of the game's with. */
  const lit = (scheme) => SCHEMES[scheme].lit;

  return { vars, titleFont, stroke, badge, key, keyLit, bar, lit, ground, gearPicture };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = GameLook;
