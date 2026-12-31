/*
 *  EVENT RULES
 *  An employee's event as the game has it made into a question for the model
 *  worker (EventValues prices the answers), and what is said of what comes
 *  back: on each answer what it brings in all, on average and with its cost
 *  taken off, green with a tick on the one to pick, red on one that loses;
 *  one short line under them; and a row for each event waiting. No DOM, no
 *  model.
 *  Runs on the site, in the extension and in Node (module.exports).
 */
const EventRules = (() => {
  const TABLE = typeof EventTable !== 'undefined' ? EventTable : require('./employee-event-table.js');
  // Less than this is nothing, in money.
  const NOTHING = 0.005;
  const coins = v => `${v < 0 ? '−' : '+'}₿${Figures.num(Math.abs(v), 2)}`;
  const first = name => String(name ?? '').split(' ')[0];

  /**
   * The question for the worker: the event with what the player's answer
   * hangs on, or null when it can't be read or needs no answer. `defs`: the
   * game's own answers by place, from the open window; EventTable's otherwise.
   */
  function question(event, defs = []) {
    if (!event || event.status !== 'pending' || !Array.isArray(event.options) || !event.participants?.length) return null;
    return {
      code: String(event.code), participants: event.participants.map(String), wage: Number.isFinite(event.params?.wage) ? event.params.wage : null,
      options: event.options.map((o, i) => ({ def: defs[i] ?? null, chance: Number.isFinite(o.chance) ? o.chance : null, critBelow: o.critBelow ?? null, critFailFrom: o.critFailFrom ?? null,
        costs: Array.isArray(o.costs) ? o.costs : null, hidden: !!o.hidden, locked: !!o.locked })),
    };
  }

  /** The events that wait for an answer, the first to run out first. */
  const waiting = (events, now) => (Array.isArray(events) ? events : []).filter(e => e?.status === 'pending' && !(Date.parse(e.expiresAt) <= now))
    .sort((a, b) => (Date.parse(a.expiresAt) || Infinity) - (Date.parse(b.expiresAt) || Infinity));

  /** The items whose price `question`'s answers hang on, but toolboxes, which the model values. */
  const itemsOf = question => [...new Set(question.options.flatMap((o, i) => {
    const def = o.def ?? TABLE.of(question.code)?.options[i];
    return [...Object.values(def?.outcomes || {}).flat(), ...(o.costs ?? def?.costs ?? [])].map(x => x.itemCode);
  }))].filter(code => code && code !== 'toolbox');

  /** An answer in English, by its place, with the names of `event`'s people in it; one the table lacks by its number among those shown. */
  function label(event, i) {
    const text = TABLE.of(event.code)?.options[i]?.label;
    const says = { name: first(event.cast?.[0]?.name), partnerName: first(event.cast?.[1]?.name) };
    return text == null ? `answer ${event.options.slice(0, i + 1).filter(o => !o.hidden).length}` : text.replace(/\{(\w+)\}/g, (_, k) => says[k] || (k in says ? 'them' : k === 'retirementStayYears' ? String(TABLE.CONFIG.retirementDays) : '…'));
  }
  const title = event => TABLE.of(event.code)?.title ?? 'An event';

  const figure = v => v == null ? 'not valued' : Math.abs(v) < NOTHING ? 'about 0' : coins(v);

  /** Each answer's mark by its place: { text, scheme }. None until they are weighed. */
  function marks(answer) {
    const out = new Map();
    if (!answer || answer.error) return out;
    for (const o of answer.options) if (!o.hidden) {
      const pick = o.i === answer.best;
      out.set(o.i, { text: `${pick ? '✓ ' : ''}${figure(o.value)}`, scheme: pick ? 'green' : o.value != null && o.value <= -NOTHING ? 'red' : 'gray' });
    }
    return out;
  }

  /** The line under the answers, as plain text: the one to pick, then what its figure hangs on. */
  function legend(event, answer) {
    if (answer.error) return `Irish tools: ${answer.error}`;
    if (answer.best == null) return "Irish tools: none of these answers can be valued.";
    const who = first(answer.name) || 'them', best = answer.options[answer.best], name = i => `“${label(event, i)}”`;
    const open = answer.options.filter(o => !o.hidden), better = open.filter(o => o.locked && o.value > best.value + NOTHING).sort((a, b) => b.value - a.value)[0];
    const any = note => open.some(o => o.notes.includes(note));
    const parts = [best.value <= -NOTHING ? `Pick ${name(answer.best)}: it costs you the least.`
      : best.value < NOTHING ? `Pick ${name(answer.best)}: the others don't pay.`
      : `Pick ${name(answer.best)}: it earns the most on average, its cost taken off.`];
    if (better) parts.push(`${name(better.i)} would bring more (${figure(better.value)}), but it's closed to you now.`);
    if (any('potential')) parts.push(`A stat gain uses up one of ${event.participants.length > 1 ? 'their' : `${who}'s`} trainings, and that is taken off.`);
    if (any('spent')) parts.push('With no potential left, a stat gain gives output for a few days instead.');
    if (any('leave')) parts.push('If someone leaves, replacing them is counted.');
    if (answer.quits[answer.best].length) parts.push(`It may make ${answer.quits[answer.best].map(first).join(' and ')} unhappy enough to quit.`);
    if (best.notes.includes('trait')) parts.push("A trait it can bring can't be valued and counts as nothing.");
    if (best.notes.includes('price')) parts.push("An item in it has no price now and counts as nothing.");
    return parts.join(' ');
  }

  /**
   * The answer to pick in a few words, for while it is out of sight below,
   * with its place: { text, scheme, slot (null: what the line under the
   * answers says, or the bar there while they are weighed) }.
   */
  function below(event, answer) {
    const { error, best } = answer ?? {};
    if (!answer || error || best == null) return { text: !answer ? 'Weighing the answers' : error ? 'Not weighed: see why' : 'No answer to pick: see below', scheme: 'gray', slot: null };
    return { text: `✓ ${label(event, best)}: ${figure(answer.options[best].value)}`, scheme: 'green', slot: best };
  }

  /**
   * An event in the list of those waiting: { title, who, left (ms to answer
   * it, null when not known), pick ({ text, value (as text), tone }, null
   * until it is weighed), ignored (what the game picks at the end, { text,
   * value }, null when that is the pick), error }.
   */
  function row(event, answer, now) {
    const who = (event.cast || []).map(c => c?.name).filter(Boolean).join(' and '), until = Date.parse(event.expiresAt);
    const out = { title: title(event), who, left: Number.isFinite(until) ? until - now : null, pick: null, ignored: null, error: answer?.error ?? null };
    if (!answer || answer.error || answer.best == null) return out;
    const at = i => ({ text: label(event, i), value: figure(answer.options[i]?.value), tone: answer.options[i]?.value <= -NOTHING ? 'neg' : '' });
    const last = Number.isInteger(event.defaultOption) ? event.defaultOption : TABLE.of(event.code)?.ignored;
    return { ...out, pick: at(answer.best), ignored: last == null || last === answer.best || !answer.options[last] ? null : at(last) };
  }

  return { question, waiting, itemsOf, label, title, figure, marks, legend, below, row };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = EventRules;
