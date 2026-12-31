/*
 *  PAGE PROBES
 *  What the game's components were given, read from the React fibers React
 *  keeps on the game's elements: the Recruit, Craft and Train windows, the
 *  item tiles, the player's bars, the rows of a battle's and a military
 *  unit's ranks, a header's figures and the game's texts by what they are
 *  called in every language, and the page sketch's look at the components
 *  above an element.
 *
 *  A probe is given an element to look in (a window, or the document) and
 *  the elements under it that match a selector the caller names, and
 *  answers in plain data: an element is named by its place in that list,
 *  `at`. read() gives the caller the answer and the list, so it can turn
 *  each place back into its element.
 *
 *  The browser shows an extension's content script the game's elements but
 *  nothing the game's scripts put on them. So the probes run in the
 *  extension's script in the page's own world (answer), and only their
 *  answers come back to the tools, as text (read, over PAGE_LINK). Both
 *  worlds see the same elements in the same order, and nothing on the page
 *  moves between the probe and the read, so a place names the same element
 *  in each. This module is in both.
 */
const PageProbes = (() => {
  // The property React keeps a component under on an element: found once.
  let fiberKey = null;

  function fiberOf(el) {
    fiberKey = fiberKey || Object.keys(el).find(k => k.startsWith('__reactFiber$')) || null;
    return fiberKey ? el[fiberKey] : null;
  }
  // A copy of the page's record in plain objects, to keep, to send to the worker, or to pass between worlds.
  const plain = x => JSON.parse(JSON.stringify(x));
  // React keeps two copies of a component it has drawn more than once and uses them in turn, but an element goes on
  // naming the copy it was made with: what that one was given can be a drawing old. The copy on the page is the one
  // among the children of its parent's copy on the page, up to the root, which knows its own. A copy never drawn
  // again is the only one. `copies`: those found so far, for one probe, as nothing is drawn meanwhile.
  let copies = new Map();
  function latest(fiber) {
    const other = fiber.alternate;
    if (!other) return fiber;
    if (!copies.has(fiber)) {
      const parent = fiber.return;
      if (!parent) copies.set(fiber, fiber.stateNode?.current || fiber);
      else for (let child = latest(parent).child; child; child = child.sibling) {
        copies.set(child, child);
        if (child.alternate) copies.set(child.alternate, child);
      }
      if (!copies.has(fiber)) copies.set(fiber, fiber);
    }
    return copies.get(fiber);
  }
  // What a component was given for what is on the page now.
  function propsOf(fiber) {
    let p = fiber.memoizedProps;
    if (fiber.alternate && fiber.alternate.memoizedProps !== p) p = latest(fiber).memoizedProps;
    return p && typeof p === 'object' ? p : null;
  }
  // A component's name, where the game gave it one. A memoised component keeps it a step away.
  const named = fiber => fiber.type?.displayName || fiber.elementType?.displayName || null;
  const num = v => Number.isFinite(v) ? v : null;

  // What `pick` makes of the nearest of `up` components above an element that it makes something of.
  function above(el, up, pick) {
    for (let fiber = fiberOf(el), i = 0; fiber && i < up; i++, fiber = fiber.return) {
      const props = propsOf(fiber), got = props && pick(props);
      if (got != null) return got;
    }
    return null;
  }

  // Components looked through above an element for a window's card, tile or list.
  const CLIMB = 6;
  // Components looked through above a window for the one given its company or hand.
  const UP = 40;
  // Components looked through above a picture for the item's own.
  const ITEM_CLIMB = 16;
  // Tiles drawn this small have no room for a mark.
  const TOO_SMALL = new Set(['inline', '4xs', '3xs', '2xs']);
  // Components looked through above a bar's fill for the bar's and the skill's.
  const BAR_CLIMB = 40;
  // Components looked at above an element for the page sketch, and property names listed for each.
  const SKETCH_CLIMB = 30, NAMES = 14;

  // The item a picture belongs to, as the game's component was given it:
  // { id, code, record, equipped }, or null when the picture is no item's
  // or its tile is too small. A weapon or a piece of equipment comes with
  // its record ({ _id, code, skills, state, maxState }) and whether the
  // game marks it equipped; scraps, a case and the like have a code alone.
  function itemOf(img) {
    try {
      for (let fiber = fiberOf(img), up = 0; fiber && up < ITEM_CLIMB; up++, fiber = fiber.return) {
        if (fiber.type?.displayName !== 'Item') continue;
        const props = propsOf(fiber);
        if (!props) continue;
        const code = props.itemCode || props.item?.code;
        if (!code || TOO_SMALL.has(props.size)) return null;
        const item = props.item?._id ? props.item : null;
        return {
          id: item ? String(item._id) : null, code: String(code), equipped: props.isEquipped === true,
          record: item ? plain({ _id: String(item._id), code: String(code), skills: item.skills || {}, state: item.state, maxState: item.maxState }) : null,
        };
      }
    } catch { /* not readable: no item */ }
    return null;
  }

  // The bar a fill belongs to, as the game's components were given it:
  // { skill, value, max, regen, minimum, reverse }, or null when it is not one of
  // the player's bars showing what they have now.
  function barOf(fill) {
    try {
      let bar = null;
      for (let fiber = fiberOf(fill), up = 0; fiber && up < BAR_CLIMB; up++, fiber = fiber.return) {
        const props = propsOf(fiber);
        if (!props) continue;
        if (!bar) {
          if ('regenCount' in props && 'max' in props) bar = props;
        } else if (typeof props.skill === 'string') {
          // The same component can show a skill's size instead of what is left of it.
          if (props.displayKey && props.displayKey !== 'currentBarValue') return null;
          const max = Number(bar.max);
          let value = Number(bar.value ?? 0);
          // The inline transform is the game's latest target, unaffected
          // by CSS transitions. Ignore the tiny rounding of its fraction.
          const scale = /^scaleX\(([0-9.e+-]+)\)$/.exec(fill.style.transform);
          if (scale && Math.abs(Number(scale[1]) * max - value) > 0.001)
            value = Math.round(Number(scale[1]) * max * 1000) / 1000;
          return { skill: String(props.skill), value, max, regen: Number(bar.regenCount),
            minimum: num(bar.minimumUsabilityValue), reverse: bar.reverse === true };
        }
      }
    } catch { /* not readable: no bar */ }
    return null;
  }

  // --- What the guide points at ---

  // Things in the employee's and the company's menus, by the key React keeps them under.
  const MENU = new Set(['move', 'fire', 'changeProducedItem', 'toggleActivation']);
  // Buttons known only by their text, by the id of its message (the same in every language):
  // Move here, All companies (back), By Company, Save, Close; in the Recruit window Reroll all and
  // Hire (someone selected); in the Train window Pick (a card selected) and Continue (one taken).
  const TEXTS = { EyKRp8: 'here', '3CpU6J': 'back', '5B53p8': 'byCompany', tfDRzk: 'save', yz7wBu: 'close',
    'kqA/hn': 'reroll', mBgoLW: 'hire', mhNEl6: 'pick', xGVfLh: 'continue' };
  // The trade window's side to buy on, a word the game has in English only.
  const BUY = 'Buy';
  // What a confirmation asks, by the id of its message: "Dismiss …?", "Move … into …?", "Trade places …?".
  const ASKS = { Nrl9pI: 'fire', rkQxII: 'move', ktZxXz: 'swap' };
  // A company's Recruit button once its hand is dealt: "Pick a candidate".
  const DEALT = 'LSs5PO';
  const ID = /^[0-9a-f]{24}$/;
  const idOf = x => x == null ? null : String(x._id ?? x);
  // The components drawn by an element and by nothing above it: from the element up to the next
  // element, or to the window's edge (a portal, React's tag 4), as [component, its properties].
  // Only those that may be something the guide knows: most are the game's boxes, texts and pictures. React
  // makes new properties for whatever it draws again, so what was once found to be nothing stays so.
  const TELLING = new Set(['employee', 'offer', 'candidate', 'companyId', 'items', 'destinations', 'onBack', 'item', 'IconComponent', 'tools', 'draft', 'group', 'title', 'isActive', 'onClick', 'productionByItem', 'cost', 'onSelectItemCode']);
  const nothing = new WeakSet();
  // Windows seen open: one of them without its mark of being shown is on its way out.
  const shown = new WeakSet();
  // Elements none of whose components are anything the guide knows: passed over until a look afresh.
  let dull = new WeakSet();
  function* ownersOf(el) {
    for (let fiber = fiberOf(el)?.return; fiber && typeof fiber.type !== 'string' && fiber.tag !== 4; fiber = fiber.return) {
      const props = propsOf(fiber);
      if (!props || nothing.has(props)) continue;
      const key = fiber.key == null ? '' : String(fiber.key).replace(/^\.\$/, '');
      if (Object.keys(props).some(name => TELLING.has(name)) || MENU.has(key) || ID.test(key)) yield [fiber, props];
      else nothing.add(props);
    }
  }
  const listOf = x => Array.isArray(x) ? x : [];
  // The message id of a component's text, when its text is one of the game's messages.
  const messageOf = p => (Array.isArray(p.children) ? p.children : [p.children]).map(c => c?.props?.id).find(id => typeof id === 'string') ?? null;
  const reason = v => typeof v === 'string' ? v : v ? true : false;
  // What a confirmation asks, from the message somewhere in what a component was given to draw: { what, who } or null.
  function asked(node, deep = 4) {
    if (!node || typeof node !== 'object' || !deep) return null;
    if (Array.isArray(node)) { for (const x of node) { const got = asked(x, deep - 1); if (got) return got; } return null; }
    const p = node.props;
    if (!p) return null;
    const what = typeof p.id === 'string' && Object.hasOwn(ASKS, p.id) ? ASKS[p.id] : 'who' in p && 'coworker' in p ? 'swap' : null;
    return what ? { what, who: typeof p.values?.name === 'string' ? p.values.name : null } : asked(p.children, deep - 1);
  }
  function askedIn(dialog) {
    for (const el of dialog.querySelectorAll('*')) {
      for (let fiber = fiberOf(el)?.return; fiber && typeof fiber.type !== 'string' && fiber.tag !== 4; fiber = fiber.return) {
        const got = asked(propsOf(fiber)?.children);
        if (got) return got;
      }
    }
    return null;
  }

  // The elements whose own components, those up to the next element, `pick` makes a name of: [{ at, name }].
  function called(els, pick) {
    const out = [];
    els.forEach((el, at) => {
      for (let fiber = fiberOf(el)?.return; fiber && typeof fiber.type !== 'string' && fiber.tag !== 4; fiber = fiber.return) {
        const props = propsOf(fiber), name = props && pick(props);
        if (name != null) { out.push({ at, name: String(name) }); break; }
      }
    });
    return out;
  }

  // Names in the rows of a list, each once: [{ at, id, rank, side, up, into }] (the fighters probe). `row` makes { id, rank,
  // shows } of what the row's component was given, `shows` being what it puts under the name; asked from the name up. The
  // place is the nearest element around the name whose own components were given that beside something else, or with
  // `inside` that one of its own; `sided`: whether the list is one side's.
  function listed(els, row, { inside = false, sided = false }) {
    const out = [], places = new Set();
    els.forEach((el, at) => {
      if (el.closest('nav,aside,[role="tooltip"]')) return;
      // What each component on the way up was given to draw, where that is several things, and how far out its element is.
      const several = [];
      let up = -1, found = null, side = null;
      for (let fiber = fiberOf(el), i = 0; fiber && i < 2 * UP && !(found && (!sided || side)); i++, fiber = fiber.return) {
        if (typeof fiber.type === 'string') up++;
        const props = propsOf(fiber);
        if (!props) continue;
        if (found) { if (typeof props.side === 'string' && 'dataType' in props) side = props.side; continue; }
        if (i >= UP) break;
        if (Array.isArray(props.children)) several.push([up, props.children]);
        found = row(props);
      }
      if (!found) return;
      let place = { up: null, into: null };
      for (const [up, children] of found.shows == null ? [] : several) {
        const drawn = children.filter(c => c != null && typeof c !== 'boolean' && c !== ''), under = drawn.findIndex(c => c === found.shows || c.props?.children === found.shows);
        if (under > 0) { place = { up, into: inside ? under : null }; break; }
      }
      // A name can be a link with a text of its own in it, both of them asked for.
      let own = el;
      for (let n = 0; n < place.up; n++) own = own?.parentElement;
      if (places.has(own)) return;
      if (place.up != null) places.add(own);
      out.push({ at, id: found.id, rank: found.rank, side, ...place });
    });
    return out;
  }

  // --- When a window is worth a search ---

  // What the searches of a window go by (the recruit, craft, train, event and signs probes): a component given one of these,
  // a card with a key of its own as each rarity's has, and a text that is one of `signs`, the messages asked about so far.
  const SOUGHT = ['offer', 'candidate', 'craftCostSteel', 'optionDef', 'activeKey'];
  const signs = new Set();
  function telling(fiber) {
    const p = fiber.memoizedProps;
    return !!p && typeof p === 'object' && (SOUGHT.some(name => name in p) || (fiber.key != null && named(fiber) === 'Card') || signs.has(messageOf(p)));
  }
  // Whether React has just drawn any of that under a component of a window (`dialog`), `was` being the component's copy from the
  // drawing before, none for a new one. A component React went past keeps its child; one it drew, or that has something drawn
  // deeper in it, has the other copy of that child, or a new one. So only what was drawn is gone through, and the components
  // that hold it. What is drawn elsewhere on the page from in here (a portal: a tooltip, a window over this one) isn't in it.
  function told(parent, was, dialog) {
    if (parent.child === was?.child) return false;
    for (let child = parent.child; child; child = child.sibling) {
      if (child.tag === 4 && !dialog.contains(child.stateNode?.containerInfo ?? null)) continue;
      const before = child.alternate;
      if (before && before.child === child.child && before.memoizedProps === child.memoizedProps) continue;
      if (telling(child) || told(child, before, dialog)) return true;
    }
    return false;
  }

  // The number of the last of React's updates that drew something in each window a search goes by. drew() has to be called
  // within every update, in the page's own world: the copies tell of the last drawing only. A new window counts as worth it.
  let drawings = new WeakMap(), updates = 0;
  function drew(page) {
    try {
      const dialogs = page.querySelectorAll('[role="dialog"]');
      updates++;
      if (dialogs.length) copies = new Map();
      for (const el of dialogs) {
        const fiber = fiberOf(el), now = fiber && latest(fiber), was = drawings.get(el);
        if (!now || was?.child === now.child) continue;
        drawings.set(el, { child: now.child, at: was && !told(now, now.alternate, el) ? was.at : updates });
      }
    } catch { drawings = new WeakMap(); }
  }

  // A flag's picture, by its country's code.
  const FLAG = /\/flags\/([^/]+)\.svg/i;

  // Each probe: (the elements the caller's selector matched, the element looked in, ...what the caller gave).
  const PROBES = {
    /**
     * The Recruit window in a dialog: { cards ([{ index, at, candidate }]),
     * boost (the Recruiter's, 0 without one, null when the odds bar was not
     * found), company (the id of the company it is for, or null) }.
     */
    recruit(els, dialog) {
      const cards = new Map();
      let boost = null;
      els.forEach((el, at) => {
        for (let fiber = fiberOf(el), up = 0; fiber && up < CLIMB; up++, fiber = fiber.return) {
          const props = propsOf(fiber);
          if (!props) continue;
          // Elements come outermost first, so the first to reach a card's component is the card.
          if (props.candidate && typeof props.candidate === 'object' && Number.isInteger(props.index)) {
            if (!cards.has(props.index)) cards.set(props.index, { index: props.index, at, candidate: plain(props.candidate) });
            break;
          }
          if (typeof props.recruiterBoost === 'number' && 'seed' in props) { boost = props.recruiterBoost; break; }
        }
      });
      if (!cards.size) return { cards: [], boost, company: null };
      const company = above(dialog, UP, p => typeof p.companyId === 'string' && p.companyId ? p.companyId : null);
      return { cards: [...cards.values()], boost, company };
    },

    /**
     * The craft window in a dialog: { cards ([[rarity, at]], a rarity's
     * card each), random (the random tile's at, or null), shown (the rarity
     * whose items are listed, or null), chosen (the item chosen there, null
     * for the random one) }.
     */
    craft(els, dialog, rarities) {
      const known = new Set(rarities), cards = new Map();
      let random = null, shown = null, chosen = null;
      els.forEach((el, at) => {
        for (let fiber = fiberOf(el), up = 0; fiber && up < CLIMB; up++, fiber = fiber.return) {
          const name = named(fiber), props = propsOf(fiber);
          if (name === 'Card' && known.has(fiber.key)) { if (!cards.has(fiber.key)) cards.set(String(fiber.key), at); break; }
          if (name === 'RandomItemOption') { random = random ?? at; break; }
          if (props && typeof props === 'object' && 'craftCostSteel' in props && typeof props.rarity === 'string') {
            shown = String(props.rarity);
            chosen = props.selectedItemCode ? String(props.selectedItemCode) : null;
            break;
          }
        }
      });
      return { cards: [...cards], random, shown, chosen };
    },

    /**
     * The Train window in a dialog, the script's own marks (`mark`, their
     * attribute) left out: { cards ([{ index, at, offer, state }]), hand
     * ({ employee, offers, drawnAt, potential, potentialMax, boosted (null
     * when the hand doesn't say), record (what their earlier cards made of
     * them, { traits ([{ code, arg }]), base (each stat) }, or null when the
     * hand doesn't say) }, or null when it could not be read) }.
     */
    train(els, dialog, mark) {
      const cards = new Map();
      els.forEach((el, at) => {
        if (el.hasAttribute(mark) || el.closest(`[${mark}]`)) return;
        for (let fiber = fiberOf(el), up = 0; fiber && up < CLIMB; up++, fiber = fiber.return) {
          const props = propsOf(fiber);
          if (props?.offer && typeof props.offer === 'object' && typeof props.offer.card === 'string' && Number.isInteger(props.index)) {
            if (!cards.has(props.index)) cards.set(props.index, { index: props.index, at, offer: plain(props.offer), state: String(props.state || '') });
            break;
          }
        }
      });
      if (!cards.size) return { cards: [], hand: null };
      const recordOf = e => e && Array.isArray(e.traits) && e.base && typeof e.base === 'object'
        ? { traits: e.traits.map(t => ({ code: String(t?.code), arg: t?.arg == null ? null : String(t.arg) })),
            base: { production: num(e.base.production), luck: num(e.base.luck), responsibility: num(e.base.responsibility) } } : null;
      const hand = above(dialog, UP, p => {
        const h = p.hand;
        return h && typeof h === 'object' && typeof h.employeeId === 'string' && Array.isArray(h.offers)
          ? { employee: h.employeeId, offers: plain(h.offers), drawnAt: typeof h.drawnAt === 'string' ? h.drawnAt : null,
              potential: num(h.potential), potentialMax: num(h.potentialMax), boosted: typeof h.boosted === 'boolean' ? h.boosted : null, record: recordOf(h.employee) }
          : null;
      });
      return { cards: [...cards.values()], hand };
    },

    /**
     * An employee's event in a dialog, the script's own marks (`mark`, their
     * attribute) left out: { options ([{ index (its place among the event's),
     * at, def (the answer as the game's settings have it) }]), event (as the
     * game's server gave it, also where the game draws no answers to it, or
     * null) }.
     */
    event(els, dialog, mark) {
      const options = new Map();
      let event = null;
      els.forEach((el, at) => {
        if (el.hasAttribute(mark) || el.closest(`[${mark}]`)) return;
        for (let fiber = fiberOf(el), up = 0; fiber && up < CLIMB; up++, fiber = fiber.return) {
          const props = propsOf(fiber), shown = props?.event;
          if (props?.optionDef && props.option && Array.isArray(shown?.options) && 'isDefault' in props) {
            const index = shown.options.indexOf(props.option);
            if (index >= 0 && !options.has(index)) options.set(index, { index, at, def: plain(props.optionDef) });
            event ??= plain(shown);
            break;
          }
        }
      });
      event ??= above(dialog, UP, p => { const shown = p.event; return Array.isArray(shown?.options) ? plain(shown) : null; });
      return { options: [...options.values()], event };
    },

    /**
     * A number that stays the same while React draws nothing in a dialog
     * that a search of it goes by, the messages `ids` among that from the
     * first time they are given; null when that isn't known.
     */
    drawing(els, dialog, ids = []) {
      for (const id of ids) signs.add(id);
      return drawings.get(dialog)?.at ?? null;
    },

    /**
     * Whether a dialog is a window by its signs (GameWindows): { titled (its
     * title is the message `title`; with none given, whether it is filled),
     * filled (it shows one of the messages `texts`, or has `tab` open among
     * its tabs; not looked for in another window) }.
     */
    signs(els, dialog, title, texts, tab) {
      // The nearest title is the window's own: one further up is of a window this one was opened from.
      const own = title && above(dialog, UP, p => p.title == null ? null : { id: p.title.props?.id ?? null });
      if (title && own?.id !== title) return { titled: false, filled: false };
      const said = new Set(texts);
      const filled = els.some(el => {
        for (let fiber = fiberOf(el)?.return; fiber && typeof fiber.type !== 'string' && fiber.tag !== 4; fiber = fiber.return) {
          const props = propsOf(fiber);
          if (props && (said.has(messageOf(props)) || (tab != null && props.activeKey === tab))) return true;
        }
        return false;
      });
      return { titled: !!title || filled, filled };
    },

    /** The item tiles among pictures, but a picture in a box the script marked (`mark`): [{ at, id, code, record, equipped }]. */
    items(imgs, root, mark) {
      const tiles = [];
      imgs.forEach((img, at) => {
        const box = img.parentElement, item = box && !box.hasAttribute(mark) ? itemOf(img) : null;
        if (item) tiles.push({ at, ...item });
      });
      return tiles;
    },

    /**
     * The fighters in a battle's rankings, by their names: [{ at, id, rank,
     * side ('attacker', 'defender', 'merged' where both are in one list, or
     * null), up, into }]. `up` is how many elements further out the row
     * keeps the name together with the damage under it, null where that
     * isn't found; `into` is null, the place being that element itself.
     */
    fighters: els => listed(els, p => Number.isFinite(p.rank) && typeof p.userId === 'string'
      ? { id: p.userId, rank: p.rank, shows: p.children } : null, { sided: true }),

    /**
     * The members in a military unit's ranks, by their names, the same way:
     * `into` is which of that element's own holds the damage and help.
     */
    members: els => {
      let shows;
      return listed(els, p => {
        if ('description' in p && 'leftIcon' in p) shows = p.description;
        return typeof p.member?.user === 'string' && Number.isFinite(p.rank) ? { id: p.member.user, rank: p.rank, shows } : null;
      }, { inside: true });
    },

    /**
     * What tells which battle something on the page is of: [{ at, … }] with
     * { id, attacker, defender } (countries) for a flag or a score's fill
     * under a component given the battle, as some cards have no link;
     * { battle } or { country }, an id, for a link to one; and { flag }, the
     * country's code, for any other flag.
     */
    battleSides(els) {
      const out = [];
      els.forEach((el, at) => {
        const link = el.localName === 'a' && /^\/(battle|country)\/([^/]+)\/?$/.exec(el.pathname);
        if (link) { out.push({ at, [link[1]]: link[2] }); return; }
        const row = above(el, UP, p => {
          const b = p.battle;
          if (typeof b?._id !== 'string' || typeof b.attacker?.country !== 'string' ||
              typeof b.defender?.country !== 'string') return null;
          return { at, id: b._id, attacker: b.attacker.country, defender: b.defender.country };
        });
        const flag = row ? null : FLAG.exec(el.src)?.[1];
        if (row || flag) out.push(row || { at, flag: flag.toLowerCase() });
      });
      return out;
    },

    /**
     * The figures in the header of a profile, a military unit or a country
     * whose keys are in `keys`: [{ at, name (the key) }]. The key is the
     * same in every language, the label over the figure is not.
     */
    figures: (els, root, keys) => called(els, p => keys.find(key => p.stat?.key === key)),

    /** The texts that are one of the game's messages in `ids`, whatever the language: [{ at, name (the id) }]. */
    messages: (els, root, ids) => called(els, p => { const id = messageOf(p); return ids.includes(id) ? id : null; }),

    /** The player's bars among bar fills: [{ at, skill, value, max, regen, minimum, reverse }]. */
    bars(fills) {
      const bars = [];
      fills.forEach((fill, at) => {
        const bar = barOf(fill);
        if (bar) bars.push({ at, ...bar });
      });
      return bars;
    },

    /** The buttons that hit in a battle, among elements: [{ at, off (a press on it doesn't hit) }]. */
    hitButtons(els) {
      const found = [];
      els.forEach((el, at) => {
        const off = above(el, UP, p => 'hold' in p && 'isDisabled' in p ? p.isDisabled === true : null);
        if (off != null) found.push({ at, off });
      });
      return found;
    },

    /**
     * What of the game's employee and company interface is on the page, for
     * the guide (Guide). Elements by place (`at`); `in` is the window an
     * element is in, by the window's place, null on the page itself:
     *   windows    the open windows, the one on top last: [{ at, kind
     *              ('employee', 'move', 'board', 'train', 'recruit',
     *              'product', 'trade', 'tool', 'confirm', 'other'), emp,
     *              company }]
     *   rows       employees: [{ at, in, emp }]
     *   badges     the mark on a row that opens the Train window: [{ at, emp }]
     *   tools      the tool's tile on a row: [{ at, emp }]
     *   slots      the tool in an employee's window: [{ at, in, emp }]
     *   cards      companies in the list: [{ at, company, collapsed, toggle (the
     *              arrow that opens and collapses it, or null) }]
     *   recruits   Recruit buttons: [{ at, company, dealt (a hand waits there) }]
     *   works      Work buttons: [{ at, company }]
     *   menus      the buttons that open a menu, and what is in it:
     *              [{ at, in, emp, company, off: { key: why it can't be pressed } }]
     *   items      an open menu's lines: [{ at, key, emp, company }]
     *   trains     the Train button in an employee's window: [{ at, in }]
     *   targets    the companies to move to: [{ at, in, company }]
     *   place      the company picked to move to: { emp, company, room } or null
     *   swaps      those there to swap with: [{ at, in, emp, can }]
     *   texts      buttons by their text: [{ at, in, text, off, active }]
     *   hands      the cards of a dealt hand, candidates or trainings:
     *              [{ at, in, slot, state ('idle', 'selected', 'unselected',
     *              and once a training is taken 'picked', 'discarded') }]
     *   closes     the button in a window's corner that closes it: [{ at, in }]
     *   confirm    a confirmation's button: its place, or null
     *   cancel     the button beside it, the same
     *   asks       what it asks: { what ('fire', 'move', 'swap'), who (a
     *              name, or null) }, or null when it isn't one of these
     *   tiles      the tool window's tools that are drawn, which is those
     *              near what is scrolled to: [{ at, in, tool }]
     *   shelf      all of that window's tools: { at (the list), in, loading,
     *              all (ids), shown (ids its filters leave, in order),
     *              columns } or null
     *   products   the items to produce: [{ at, in, item, active }]
     *   submits    that window's button, and the trade window's: [{ at, in }]
     *   costs      what a window's button takes: [{ in, items: { code: how many } }]
     *   trade      the window to buy or sell an item: { in, item, mode ('buy',
     *              'sell') } or null
     *   board      My workforce: { rows: [{ at, emp, company }], groups:
     *              [{ at, company }], moves (how many are made there),
     *              canSave, over (a company over its limit) } or null
     *   opener     the card that opens My workforce: its place, or null
     */
    guide(els, root, afresh = true) {
      if (afresh) dull = new WeakSet();
      const out = { windows: [], rows: [], badges: [], tools: [], slots: [], cards: [], recruits: [], works: [], menus: [], items: [], trains: [], targets: [], place: null,
        swaps: [], texts: [], hands: [], closes: [], confirm: null, cancel: null, asks: null, tiles: [], shelf: null, products: [], submits: [], costs: [], trade: null, board: null, opener: null };
      const place = new Map(els.map((el, at) => [el, at])), windows = new Map(), seen = new Set();
      const windowOf = el => { if (!dialogs) return null; const w = el.closest('[role="dialog"][aria-modal="true"]'); return w ? place.get(w) ?? null : null; };
      const kind = (at, name, more = {}) => { const w = windows.get(at); if (w && w.kind === 'other') Object.assign(w, { kind: name }, more); };
      // The first element a component draws, once: `name` and what tells one from another.
      const first = (...key) => { const k = key.join('|'); return !seen.has(k) && !!seen.add(k); };
      const companyAbove = el => above(el, UP, p => typeof p.companyId === 'string' && p.companyId ? p.companyId : null);
      // The tool window's list, whichever of its parts is met first.
      const shelf = within => out.shelf?.in === within ? out.shelf : (out.shelf = { at: null, in: within, loading: false, all: [], shown: [], columns: 1 });
      let draft = null, companyOf = null, dialogs = 0;
      els.forEach((el, at) => {
        const dialog = el.getAttribute('role') === 'dialog' && el.getAttribute('aria-modal') === 'true', visible = dialog ? el.getAttribute('data-visible') : 'false';
        if (dialog) dialogs++;
        // The game marks a window as shown just after it is there, and takes the mark off a moment before it goes.
        if (visible !== 'false' && (visible != null || !shown.has(el))) {
          if (visible != null) shown.add(el);
          const w = { at, kind: 'other', emp: null, company: null };
          windows.set(at, w);
          out.windows.push(w);
          const holder = above(el, UP, p => 'offered' in p && 'onPick' in p ? p : null);
          if (holder) { kind(at, 'tool', { emp: above(el, UP, p => idOf(p.employee)) }); shelf(at).loading = holder.isLoading === true; }
          const deal = above(el, UP, p => typeof p.setFormMode === 'function' && typeof p.itemCode === 'string' ? p : null);
          if (deal) { kind(at, 'trade'); out.trade = { in: at, item: deal.itemCode, mode: String(deal.formMode || '') }; }
        }
        const within = windowOf(el);
        if (/^company-work-/.test(el.id)) out.works.push({ at, company: el.id.slice('company-work-'.length) });
        if (el.classList.contains('employee-train-button')) out.trains.push({ at, in: within });
        if (/^item-code-selector-/.test(el.id) && within != null) {
          // Told to the item's tile, which can draw its tooltip's element between itself and this one.
          const active = above(el, UP, p => typeof p.isActive === 'boolean' ? p.isActive : null) === true;
          out.products.push({ at, in: within, item: el.id.slice('item-code-selector-'.length), active });
          kind(within, 'product', { company: companyAbove(el) });
        }
        // By what is written on it: a button that says nothing of its type, a window's corner, has that one too.
        if (within != null && el.localName === 'button' && el.getAttribute('type') === 'submit') out.submits.push({ at, in: within });
        // The confirmation's two words are the same in every language.
        if (windows.has(within) && el.localName === 'button' && el.textContent.trim() === 'Confirm') {
          const cancel = [...els[within].querySelectorAll('button')].find(b => b.textContent.trim() === 'Cancel');
          if (cancel) { Object.assign(out, { confirm: at, cancel: place.get(cancel) ?? null, asks: askedIn(els[within]) }); kind(within, 'confirm'); }
        }

        if (dull.has(el)) return;
        let known = false, says = null;
        for (const [fiber, p] of ownersOf(el)) {
          known = true;
          const emp = p.employee && typeof p.employee === 'object' ? idOf(p.employee) : null, key = fiber.key == null ? null : String(fiber.key).replace(/^\.\$/, '');
          says = says ?? messageOf(p);
          if ((p.offer && typeof p.offer.card === 'string' || p.candidate && typeof p.candidate === 'object') && within != null && Number.isInteger(p.index) && first('hand', within, p.index)) out.hands.push({ at, in: within, slot: p.index, state: String(p.state || '') });
          if (key === 'Close' && within != null && el.localName === 'button' && first('corner', within)) out.closes.push({ at, in: within });
          if (p.offer && typeof p.offer.card === 'string') kind(within, 'train', { emp: above(el, UP, q => q.hand?.employeeId ? String(q.hand.employeeId) : null) });
          if (p.candidate && Number.isInteger(p.index)) kind(within, 'recruit', { company: companyAbove(el) });
          if (emp && 'onOpenEvent' in p && 'invalidateQueryKeys' in p) kind(within, 'employee', { emp });
          if (emp && 'canManage' in p && !('isOpen' in p) && !('companyItemCode' in p) && !('onClose' in p) && first('row', within, emp)) out.rows.push({ at, in: within, emp });
          if (emp && 'eventColorScheme' in p && !('onToolClick' in p) && p.canTrain && p.onTrain && first('badge', emp)) out.badges.push({ at, emp });
          if (p.size === '3xs' && (p.item || 'IconComponent' in p)) {
            const holder = above(el, UP, q => typeof q.onToolClick === 'function' ? idOf(q.employee) : null);
            if (holder && first('tool', holder)) out.tools.push({ at, emp: holder });
          }
          if (within != null && emp && 'companyItemCode' in p && 'canManage' in p && first('slot', within, emp)) out.slots.push({ at, in: within, emp });
          if (typeof p.companyId === 'string') {
            if ('onToggleCollapsed' in p && first('card', p.companyId)) out.cards.push({ at, company: p.companyId, collapsed: !!p.isCollapsed, toggle: null });
            if ('onDealt' in p && 'cap' in p && first('recruit', p.companyId)) out.recruits.push({ at, company: p.companyId, dealt: says === DEALT });
          }
          // The arrow that opens a collapsed company: the one part of its card that does.
          if (within == null && typeof p['aria-expanded'] === 'boolean' && typeof p.onClick === 'function') {
            const company = above(el, UP, q => q.onToggleCollapsed === p.onClick ? q.companyId : null), card = company && out.cards.find(c => c.company === company);
            if (card) card.toggle ??= at;
          }
          const lines = listOf(p.items).filter(i => MENU.has(i?.key));
          if (lines.length) {
            const whose = above(el, UP, q => 'onOpenEvent' in q ? idOf(q.employee) : null), company = whose ? null : companyAbove(el);
            if (first('menu', whose, company)) out.menus.push({ at, in: within, emp: whose, company,
              off: Object.fromEntries(lines.filter(i => i.disabled || i.hidden).map(i => [i.key, reason(i.disabled || i.hidden)])) });
          }
          if (MENU.has(key)) {
            const whose = above(el, UP, q => 'onOpenEvent' in q ? idOf(q.employee) : null), company = whose ? null : companyAbove(el);
            if (first('item', key, whose, company)) out.items.push({ at, key, emp: whose, company });
          }
          if (within != null) {
            if (Array.isArray(p.destinations)) kind(within, 'move', { emp: idOf(p.who?.props?.employee) });
            if (key && ID.test(key) && typeof p.onClick === 'function' && !emp && first('target', within, key)) out.targets.push({ at, in: within, company: key });
            if ('onBack' in p && p.to?.props?.company) {
              out.place = { emp: idOf(p.who?.props?.employee), company: idOf(p.to.props.company), room: !(p.to.props.count >= p.to.props.cap) };
              kind(within, 'move', { emp: out.place.emp });
            }
            if (emp && 'dimmed' in p && 'onClick' in p && first('swap', within, emp)) out.swaps.push({ at, in: within, emp, can: typeof p.onClick === 'function' });
            if (p.item?._id && 'isSelected' in p && first('tile', within, p.item._id)) out.tiles.push({ at, in: within, tool: String(p.item._id) });
            if (Array.isArray(p.tools) && 'equippedIds' in p && 'maxSelected' in p && first('shelf', within)) shelf(within).all = listOf(p.tools).map(idOf);
            if (Array.isArray(p.items) && 'scrollMargin' in p && Number.isInteger(p.columns) && first('grid', within)) Object.assign(shelf(within), { at, shown: listOf(p.items).map(idOf), columns: p.columns });
            if (p.type === 'submit' && p.cost?.items && first('cost', within)) out.costs.push({ in: within, items: plain(p.cost.items) });
            // The item can be changed in the trade window itself.
            if ('onSelectItemCode' in p && typeof p.itemCode === 'string' && out.trade?.in === within) out.trade.item = p.itemCode;
            const text = typeof p.onClick !== 'function' ? null : p.children === BUY && 'isActive' in p ? 'buy' : TEXTS[messageOf(p)];
            if (text && first('text', within, text)) out.texts.push({ at, in: within, text, off: !!p.isDisabled, active: !!p.isActive });
          }
          if (p.draft?.entries && p.draft.groups) {
            if (!draft) {
              draft = p.draft;
              companyOf = new Map();
              let now = null;
              for (const x of draft.entries) { if (x.kind === 'company') now = String(x.companyId); else if (x.kind === 'employee') companyOf.set(String(x.id), now); }
              out.board = { rows: [], groups: [], moves: draft.movedIds?.size ?? 0, canSave: !!draft.canSave, over: !!draft.hasOverCap };
            }
            kind(within, 'board');
            const entry = Number.isInteger(p.index) ? draft.entries[p.index] : null;
            if (entry?.kind === 'employee' && first('seat', entry.id)) out.board.rows.push({ at, emp: String(entry.id), company: companyOf.get(String(entry.id)) ?? null });
            if (p.group?.companyId && first('group', p.group.companyId)) out.board.groups.push({ at, company: String(p.group.companyId) });
          }
          // The Workforce card, which is what is pressed: by the profit it shows of everyone together,
          // or, with nobody employed, by its heading. The card is as wide as the page, unlike what explains a figure.
          if (out.opener == null && within == null && ('productionByItem' in p || p.title?.props?.id === 'qXrvaN')) {
            for (let up = el, n = 0; up && n < UP && out.opener == null; up = up.parentElement, n++) {
              for (const [, q] of ownersOf(up)) if (typeof q.onClick === 'function' && q.w === '100%' && place.has(up)) out.opener = place.get(up);
            }
          }
        }
        if (!known) dull.add(el);
      });
      // My workforce drawn by anything but company has nobody to drag: it is known by its tabs.
      for (const t of out.texts) if (t.text === 'byCompany') kind(t.in, 'board');
      return out;
    },

    /**
     * For the page sketch, what the components above an element were
     * given, a line each: each one's property names, an array with its
     * length, and a record of the game's (it has an _id or a code) with its
     * own keys and whether `known` (ids) holds its _id. Never a value.
     */
    given(els, el, known) {
      const ids = new Set(known), out = [];
      try {
        const first = fiberOf(el);
        if (!first) return ['    no component on this element'];
        for (let fiber = first, up = 0; fiber && up < SKETCH_CLIMB; up++, fiber = fiber.return) {
          const props = propsOf(fiber);
          if (!props || typeof fiber.type === 'string') continue;
          const names = Object.keys(props).filter(k => k !== 'children').slice(0, NAMES).map(k => {
            const v = props[k];
            if (Array.isArray(v)) return `${k}[${v.length}]`;
            if (!v || typeof v !== 'object' || !('_id' in v || 'code' in v)) return typeof v === 'string' && ids.has(v) ? `${k} (an id of the inventory's)` : k;
            return `${k}{${Object.keys(v).slice(0, 16).join(',')}}${'_id' in v ? ` (_id ${ids.has(v._id) ? 'is' : 'is not'} in the inventory)` : ''}`;
          });
          if (names.length) out.push(`    ${up} up: ${names.join(', ')}`);
        }
      } catch (e) {
        out.push(`    not readable (${e.name}: ${String(e.message).slice(0, 80)})`);
      }
      return out.length ? out : ['    no properties found'];
    },
  };

  const matched = (root, select) => select ? [...root.querySelectorAll(select)] : [];

  /** A probe's answer, where the page's own objects are: what the page's world runs for the content script. */
  function answer(name, root, select, args) {
    if (!Object.hasOwn(PROBES, name)) throw new Error(`no probe ${name}`);
    copies = new Map();
    return PROBES[name](matched(root, select), root, ...args);
  }

  /**
   * Runs a probe on `root`, over the elements under it that match `select`
   * (none without one): { data (its answer), els (those elements, which
   * the answer's places name) }. For the content script. Throws when the
   * script in the page doesn't answer.
   */
  function read(name, root, select, ...args) {
    return { data: PAGE_LINK.probe(name, root, select, args), els: matched(root, select) };
  }

  /**
   * Goes to a page of the game's own (`path`, on this site), as its links
   * do: by the game's router, so nothing is loaded again. False when the
   * router isn't there.
   */
  function visit(path) {
    const router = window.next?.router;
    if (!/^\/(?!\/)/.test(path) || typeof router?.push !== 'function') return false;
    router.push(path);
    return true;
  }
  PROBES.visit = (els, root, path) => visit(path);

  /** Whether React has drawn anything of the page. For the page's own world. */
  const drawn = page => [...page.querySelectorAll('body *')].some(fiberOf);

  /** React's root of what it has drawn on the page (root.current is the tree), or null. For the page's own world. */
  function root(page) {
    const el = [...page.querySelectorAll('body *')].find(fiberOf);
    let fiber = el && fiberOf(el);
    while (fiber?.return) fiber = fiber.return;
    return fiber?.stateNode?.current ? fiber.stateNode : null;
  }

  return { read, answer, drawn, root, drew };
})();
