/*
 *  PAGE PROBES
 *  What the game's components were given, read from the React fibers React
 *  keeps on the game's elements: the Recruit, Craft and Train windows, the
 *  item tiles, the player's bars, and the page sketch's look at the
 *  components above an element.
 *
 *  A probe is given an element to look in (a window, or the document) and
 *  the elements under it that match a selector the caller names, and
 *  answers in plain data: an element is named by its place in that list,
 *  `at`. read() gives the caller the answer and the list, so it can turn
 *  each place back into its element.
 *
 *  Where the probes run: in Firefox the extension's content script reads
 *  the page's elements itself, through wrappedJSObject. Chrome shows an
 *  extension's content script the game's elements but nothing the game's
 *  scripts put on them, so there the
 *  probes run in the extension's script in the page's own world, and only
 *  their answers come back, as text (Bridge.pageLink). Both worlds see the
 *  same elements in the same order, and nothing on the page moves between
 *  the probe and the read, so a place names the same element in each.
 *  Runs in the page's world too, on its own.
 */
const PageProbes = (() => {
  // The property React keeps a component under on an element: found once.
  let fiberKey = null;

  function fiberOf(el) {
    // The page's own element: a script run apart from the page is shown a wrapper.
    const raw = el.wrappedJSObject || el;
    fiberKey = fiberKey || Object.keys(raw).find(k => k.startsWith('__reactFiber$')) || null;
    return fiberKey ? raw[fiberKey] : null;
  }
  // A copy of the page's record in plain objects, to keep, to send to the worker, or to pass between worlds.
  const plain = x => JSON.parse(JSON.stringify(x));
  const propsOf = fiber => { const p = fiber.memoizedProps; return p && typeof p === 'object' ? p : null; };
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
        const props = fiber.memoizedProps;
        if (fiber.type?.displayName !== 'Item' || !props) continue;
        const code = props.itemCode || props.item?.code;
        if (!code || TOO_SMALL.has(props.size)) return null;
        const item = props.item?._id ? props.item : null, skills = {};
        for (const k of Object.keys(item?.skills || {})) skills[k] = item.skills[k];
        return {
          id: item ? String(item._id) : null, code: String(code), equipped: props.isEquipped === true,
          record: item ? plain({ _id: String(item._id), code: String(code), skills, state: item.state, maxState: item.maxState }) : null,
        };
      }
    } catch { /* not readable: no item */ }
    return null;
  }

  // The bar a fill belongs to, as the game's components were given it:
  // { skill, value, max, regen, reverse }, or null when it is not one of
  // the player's bars showing what they have now.
  function barOf(fill) {
    try {
      // React may leave the DOM pointer on the previous render. Choose
      // the committed tree before reading the bar's value and refill.
      let start = fiberOf(fill);
      if (start?.alternate) {
        let root = start;
        while (root.return) root = root.return;
        if (root.stateNode?.current === root.alternate) start = start.alternate;
      }
      let bar = null;
      for (let fiber = start, up = 0; fiber && up < BAR_CLIMB; up++, fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (!props || typeof props !== 'object') continue;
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
  // Move here, All companies (back), By Company, Save.
  const TEXTS = { EyKRp8: 'here', '3CpU6J': 'back', '5B53p8': 'byCompany', tfDRzk: 'save' };
  const ID = /^[0-9a-f]{24}$/;
  const idOf = x => x == null ? null : String(x._id ?? x);
  // The components drawn by an element and by nothing above it: from the element up to the next
  // element, or to the window's edge (a portal, React's tag 4), as [component, its properties].
  // Only those that may be something the guide knows: most are the game's boxes, texts and pictures. React
  // makes new properties for whatever it draws again, so what was once found to be nothing stays so. One
  // reading of the names stands for a question about each: across Firefox's worlds every question counts.
  const TELLING = new Set(['employee', 'offer', 'candidate', 'companyId', 'items', 'destinations', 'onBack', 'item', 'IconComponent', 'tools', 'draft', 'group', 'title', 'isActive', 'onClick']);
  const nothing = new WeakSet();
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
  // The message id of a component's text, when its text is one of the game's messages.
  // One of the page's arrays as our own: in Firefox the page's own methods can't be handed our functions.
  const listOf = x => Array.isArray(x) ? Array.from(x) : [];
  const messageOf = p => (Array.isArray(p.children) ? listOf(p.children) : [p.children]).map(c => c?.props?.id).find(id => typeof id === 'string') ?? null;
  const reason = v => typeof v === 'string' ? v : v ? true : false;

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
          const name = named(fiber), props = fiber.memoizedProps;
          // Elements come outermost first, so the first to reach a component is its own.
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
     * when the hand doesn't say) }, or null when it could not be read) }.
     */
    train(els, dialog, mark) {
      const cards = new Map();
      els.forEach((el, at) => {
        if (el.hasAttribute(mark) || el.closest(`[${mark}]`)) return;
        for (let fiber = fiberOf(el), up = 0; fiber && up < CLIMB; up++, fiber = fiber.return) {
          const props = propsOf(fiber);
          // Elements come outermost first, so the first to reach a card's component is the card.
          if (props?.offer && typeof props.offer === 'object' && typeof props.offer.card === 'string' && Number.isInteger(props.index)) {
            if (!cards.has(props.index)) cards.set(props.index, { index: props.index, at, offer: plain(props.offer), state: String(props.state || '') });
            break;
          }
        }
      });
      if (!cards.size) return { cards: [], hand: null };
      const hand = above(dialog, UP, p => {
        const h = p.hand;
        return h && typeof h === 'object' && typeof h.employeeId === 'string' && Array.isArray(h.offers)
          ? { employee: h.employeeId, offers: plain(h.offers), drawnAt: typeof h.drawnAt === 'string' ? h.drawnAt : null,
              potential: num(h.potential), potentialMax: num(h.potentialMax), boosted: typeof h.boosted === 'boolean' ? h.boosted : null }
          : null;
      });
      return { cards: [...cards.values()], hand };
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

    // A ranking row has one avatar and one name for the same fighter.
    fighters(els) {
      const out = [];
      els.forEach((el, at) => {
        const fighter = above(el, UP, p => Number.isFinite(p.rank) && typeof p.userId === 'string'
          ? { id: p.userId, rank: p.rank } : null);
        if (fighter) out.push({ at, ...fighter });
      });
      return out;
    },

    // Battle cards can have disabled links. The score bar and flags still
    // sit beneath the component that received the two sides.
    battleSides(els) {
      const out = [];
      els.forEach((el, at) => {
        const row = above(el, UP, p => {
          const b = p.battle;
          if (typeof b?._id !== 'string' || typeof b.attacker?.country !== 'string' ||
              typeof b.defender?.country !== 'string') return null;
          return { at, id: b._id, attacker: b.attacker.country, defender: b.defender.country };
        });
        if (row) out.push(row);
      });
      return out;
    },

    /** The player's bars among bar fills: [{ at, skill, value, max, regen, reverse }]. */
    bars(fills) {
      const bars = [];
      fills.forEach((fill, at) => {
        const bar = barOf(fill);
        if (bar) bars.push({ at, ...bar });
      });
      return bars;
    },

    /**
     * What of the game's employee and company interface is on the page, for
     * the guide (Guide). Elements by place (`at`); `in` is the window an
     * element is in, by the window's place, null on the page itself:
     *   windows    the open windows, the one on top last: [{ at, kind
     *              ('employee', 'move', 'board', 'train', 'recruit',
     *              'product', 'tool', 'confirm', 'other'), emp, company }]
     *   rows       employees: [{ at, in, emp }]
     *   badges     the mark on a row that opens the Train window: [{ at, emp }]
     *   tools      the tool's tile on a row: [{ at, emp }]
     *   slots      the tool in an employee's window: [{ at, in, emp }]
     *   cards      companies in the list: [{ at, company, collapsed }]
     *   recruits   Recruit buttons: [{ at, company }]
     *   works      Work buttons: [{ at, company }]
     *   menus      the buttons that open a menu, and what is in it:
     *              [{ at, in, emp, company, off: { key: why it can't be pressed } }]
     *   items      an open menu's lines: [{ at, key, emp, company }]
     *   trains     the Train button in an employee's window: [{ at, in }]
     *   targets    the companies to move to: [{ at, in, company }]
     *   place      the company picked to move to: { emp, company, room } or null
     *   swaps      those there to swap with: [{ at, in, emp, can }]
     *   texts      buttons by their text: [{ at, in, text, off, active }]
     *   confirm    a confirmation's button: its place, or null
     *   tiles      the tool window's tools that are drawn, which is those
     *              near what is scrolled to: [{ at, in, tool }]
     *   shelf      all of that window's tools: { at (the list), in, loading,
     *              all (ids), shown (ids its filters leave, in order),
     *              columns } or null
     *   products   the items to produce: [{ at, in, item, active }]
     *   submits    that window's button: [{ at, in }]
     *   board      My workforce: { rows: [{ at, emp, company }], groups:
     *              [{ at, company }], moves (how many are made there),
     *              canSave, over (a company over its limit) } or null
     *   opener     the card that opens My workforce: its place, or null
     */
    guide(els, root, afresh = true) {
      if (afresh) dull = new WeakSet();
      const out = { windows: [], rows: [], badges: [], tools: [], slots: [], cards: [], recruits: [], works: [], menus: [], items: [], trains: [], targets: [], place: null,
        swaps: [], texts: [], confirm: null, tiles: [], shelf: null, products: [], submits: [], board: null, opener: null };
      const place = new Map(els.map((el, at) => [el, at])), windows = new Map(), seen = new Set();
      const windowOf = el => { if (!windows.size) return null; const w = el.closest('[role="dialog"][aria-modal="true"]'); return w ? place.get(w) ?? null : null; };
      const kind = (at, name, more = {}) => { const w = windows.get(at); if (w && w.kind === 'other') Object.assign(w, { kind: name }, more); };
      // The first element a component draws, once: `name` and what tells one from another.
      const first = (...key) => { const k = key.join('|'); return !seen.has(k) && !!seen.add(k); };
      const companyAbove = el => above(el, UP, p => typeof p.companyId === 'string' && p.companyId ? p.companyId : null);
      // The tool window's list, whichever of its parts is met first.
      const shelf = within => out.shelf?.in === within ? out.shelf : (out.shelf = { at: null, in: within, loading: false, all: [], shown: [], columns: 1 });
      let draft = null, companyOf = null;
      els.forEach((el, at) => {
        if (el.getAttribute('role') === 'dialog' && el.getAttribute('aria-modal') === 'true' && el.getAttribute('data-visible') !== 'false') {
          const w = { at, kind: 'other', emp: null, company: null };
          windows.set(at, w);
          out.windows.push(w);
          const holder = above(el, UP, p => 'offered' in p && 'onPick' in p ? p : null);
          if (holder) { kind(at, 'tool', { emp: above(el, UP, p => idOf(p.employee)) }); shelf(at).loading = holder.isLoading === true; }
        }
        const within = windowOf(el);
        if (/^company-work-/.test(el.id)) out.works.push({ at, company: el.id.slice('company-work-'.length) });
        if (el.classList.contains('employee-train-button')) out.trains.push({ at, in: within });
        if (/^item-code-selector-/.test(el.id) && within != null) {
          let active = false;
          for (const [, p] of ownersOf(el)) if (p.isActive === true) active = true;
          out.products.push({ at, in: within, item: el.id.slice('item-code-selector-'.length), active });
          kind(within, 'product', { company: companyAbove(el) });
        }
        if (within != null && el.localName === 'button' && el.type === 'submit') out.submits.push({ at, in: within });
        // The confirmation's two words are the same in every language.
        if (within != null && el.localName === 'button' && el.textContent.trim() === 'Confirm'
          && [...els[within].querySelectorAll('button')].some(b => b.textContent.trim() === 'Cancel')) { out.confirm = at; kind(within, 'confirm'); }

        if (dull.has(el)) return;
        let known = false;
        for (const [fiber, p] of ownersOf(el)) {
          known = true;
          const emp = p.employee && typeof p.employee === 'object' ? idOf(p.employee) : null, key = fiber.key == null ? null : String(fiber.key).replace(/^\.\$/, '');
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
            if ('onToggleCollapsed' in p && first('card', p.companyId)) out.cards.push({ at, company: p.companyId, collapsed: !!p.isCollapsed });
            if ('onDealt' in p && 'cap' in p && first('recruit', p.companyId)) out.recruits.push({ at, company: p.companyId });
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
            const text = typeof p.onClick === 'function' ? TEXTS[messageOf(p)] : null;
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
          // The Workforce card's heading; the card is what is pressed.
          if (out.opener == null && within == null && p.title?.props?.id === 'qXrvaN') {
            for (let up = el, n = 0; up && n < CLIMB && out.opener == null; up = up.parentElement, n++) {
              for (const [, q] of ownersOf(up)) if (typeof q.onClick === 'function' && place.has(up)) out.opener = place.get(up);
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
        const raw = el.wrappedJSObject || el;
        const key = Object.keys(raw).find(k => k.startsWith('__reactFiber$'));
        if (!key) return ['    no component on this element'];
        for (let fiber = raw[key], up = 0; fiber && up < SKETCH_CLIMB; up++, fiber = fiber.return) {
          const props = fiber.memoizedProps;
          if (!props || typeof props !== 'object' || typeof fiber.type === 'string') continue;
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

  /** A probe's answer, run here: what the page's world runs for the content script, or the script for itself. */
  function answer(name, root, select, args) {
    if (!Object.hasOwn(PROBES, name)) throw new Error(`no probe ${name}`);
    return PROBES[name](matched(root, select), root, ...args);
  }

  /**
   * Runs a probe on `root`, over the elements under it that match `select`
   * (none without one): { data (its answer), els (those elements, which
   * the answer's places name) }. Throws when the page's world can't be read.
   */
  function read(name, root, select, ...args) {
    const link = typeof Bridge === 'object' ? Bridge.pageLink : null;
    const data = link ? link.probe(name, root, select, args) : answer(name, root, select, args);
    return { data, els: matched(root, select) };
  }

  /**
   * Goes to a page of the game's own (`path`, on this site), as its links
   * do: by the game's router, so nothing is loaded again. Runs where the
   * page's own objects are: false when the router isn't there.
   */
  function visit(path) {
    const router = (window.wrappedJSObject || window).next?.router;
    if (!/^\/(?!\/)/.test(path) || typeof router?.push !== 'function') return false;
    router.push(path);
    return true;
  }
  PROBES.visit = (els, root, path) => visit(path);

  return { read, answer };
})();
