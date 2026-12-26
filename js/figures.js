/*
 *  FIGURES
 *  How the figures, dates and times a player reads are written. On the site
 *  that is their browser's way: 1,234.5 in English, 1.234,5 in German. In
 *  the game's own pages the tools write them as the game does, with
 *  use(GAME). The words around them are English either way, and the digits
 *  are always 0 to 9.
 *
 *  Only for text to read: a style, a key, an address and the value of a
 *  number field keep JavaScript's own form.
 *
 *    num(v, least, most)  a number with `least` to `most` decimals: exactly
 *                         `least` without `most`, up to 3 without either
 *    time(at, more)       the hour and minute
 *    day(at, more)        the day and month
 *    moment(at, more)     the day, month and year with the time
 *                         `more`: further options of Intl.DateTimeFormat,
 *                         such as the year or a time zone
 *    read(text)           a number a player typed: NaN when it isn't one
 *    use(language)        a language tag instead of the browser's
 *
 *  Runs on pages, in their workers and in Node (module.exports).
 */
const Figures = (() => {
  // The game writes every figure with a point, its dates as "Dec 6" and its
  // times on 24 hours, whichever language it is played in.
  const GAME = 'en-US-u-hc-h23';

  let language, parts;   // `parts`: what thousands are parted with, once asked
  // Each format is made once: making one takes tens of times longer than using it.
  const made = new Map();
  function format(Kind, options) {
    const key = Kind.name + JSON.stringify(options);
    if (!made.has(key)) made.set(key, new Kind(language, { numberingSystem: 'latn', ...options }));
    return made.get(key);
  }
  function use(tag) {
    language = tag;
    parts = undefined;
    made.clear();
  }

  const num = (v, least, most = least) => format(Intl.NumberFormat, { minimumFractionDigits: least, maximumFractionDigits: most }).format(v);
  const at = (when, options) => format(Intl.DateTimeFormat, options).format(new Date(when));
  const time = (when, more) => at(when, { hour: '2-digit', minute: '2-digit', ...more });
  const day = (when, more) => at(when, { day: 'numeric', month: 'short', ...more });
  const moment = (when, more) => at(when, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...more });

  /**
   * What the player typed, written their way or as the game writes it: a
   * lone point or comma is the decimal sign, unless it is the one their
   * language parts thousands with and three digits follow. With both, the
   * last is the decimal sign.
   */
  function read(text) {
    const s = String(text).replace(/[\s'’]/g, ''), signs = s.replace(/[^.,]/g, '');
    if (!s) return NaN;
    parts ??= format(Intl.NumberFormat, {}).formatToParts(12345).find(p => p.type === 'group')?.value;
    const last = signs.at(-1), both = signs.includes('.') && signs.includes(',');
    const whole = !both && (signs.length > 1 || last === parts && /^[1-9]\d{0,2}[.,]\d{3}$/.test(s));
    return Number(whole ? s.replace(/[.,]/g, '') : s.replace(/[.,]/g, sign => sign === last ? '.' : ''));
  }

  return { GAME, num, time, day, moment, read, use };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Figures;
