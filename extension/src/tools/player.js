/*
 *  THE PLAYER
 *  Who is playing, as the game loaded them. The game loads the player once,
 *  as its page starts, and the script can start after that (an extension
 *  switched on or updated while the game is open): so the player is kept
 *  from one page to the next, and stands in until the game loads them
 *  again. Kept: the id, the name, the country, what is equipped and when a
 *  pill's buff and debuff end, in the extension's storage on this browser.
 */
const Player = (() => {
  const KEPT = 'player';
  let kept = Bridge.get(KEPT, null);

  // When a buff and a debuff end, as times, from the player's record: null for one the player does not have.
  const time = (v) => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? t : null; };
  const ends = (buffs) => ({ buffEnd: time(buffs?.buffEndAt), debuffEnd: time(buffs?.debuffEndAt) });

  GameData.want('user.getMe');
  GameData.want('inventory.equippedItems');
  GameData.onChange(names => {
    const me = names.includes('user.getMe') ? GameData.get('user.getMe') : null;
    if (!me?._id) return;
    const before = JSON.stringify(kept);
    kept = { _id: me._id, username: me.username, country: me.country, equipment: { ...me.equipment }, effects: ends(me.buffs) };
    // A hit or a meal changes the player, and nothing of what is kept.
    if (JSON.stringify(kept) !== before) Bridge.set(KEPT, kept);
  });

  /** The player: { _id, username, country, equipment }, or null when the game has never been heard loading them. */
  const me = () => GameData.get('user.getMe') || kept;

  /**
   * When the player's buff and debuff end: { buffEnd, debuffEnd }, each a
   * time or null. A pill gives both, the debuff following the buff. The
   * game loads the player again when a pill is taken.
   */
  const effects = () => (GameData.get('user.getMe') ? ends(GameData.get('user.getMe').buffs) : kept?.effects) || ends(null);

  /** Whether the player is the one kept from an earlier page, not yet loaded on this one. */
  const fromBefore = () => !GameData.get('user.getMe') && !!kept;

  // The ids in a set of slots, each holding an item's id or its record.
  const idsIn = (slots) => Object.values(slots || {}).map(v => v && typeof v === 'object' ? v._id : v).filter(Boolean);

  /**
   * The ids of the items the player has equipped: from whichever the game
   * loaded last, the player or their equipped items, else as kept.
   */
  function equipped() {
    const live = [['user.getMe', (me) => me.equipment], ['inventory.equippedItems', (slots) => slots]]
      .filter(([name]) => GameData.get(name)).sort((a, b) => GameData.at(b[0]) - GameData.at(a[0]))[0];
    return new Set(idsIn(live ? live[1](GameData.get(live[0])) : kept?.equipment));
  }

  // The player's own inventory, by the two names the game asks for it: on
  // every page with no owner given, and in its dismantle window.
  const INVENTORIES = ['inventory.getById', 'inventory.getMyInventory'];
  /**
   * The player's inventory as the game has it: { items, at (when the game
   * loaded it: what it changed since by itself is in the items) }, or null
   * until it has.
   */
  const inventory = () => INVENTORIES.map(name => ({ items: GameData.get(name)?.items, at: GameData.at(name), changed: GameData.changed(name) }))
    .filter(x => x.items).sort((a, b) => b.changed - a.changed)[0] || null;

  // The alliance's answer for each player and country, by `id country`:
  // { wait } while it is asked, then { ok } or { message }. checkAlliance
  // asks for the alliance's members once a page, however many players or
  // checks, and the answer is kept for the page.
  const verdicts = new Map(), gateListeners = new Set();

  /**
   * Who may use a tool: { wait } until the game has loaded the player and
   * the alliance has answered for their country, then { ok } or
   * { message }. `wait` and `message` are the text to show. A view passes
   * this before it reads or asks for anything; onGate says when the
   * answer comes.
   */
  function gate() {
    const player = me();
    if (!player) return { wait: 'Waiting for the game to load your profile. Reload the page if this stays.' };
    const key = `${player._id} ${player.country ?? ''}`;
    if (!verdicts.has(key)) {
      verdicts.set(key, { wait: `Checking that your country is in ${ALLIANCE_NAME}…` });
      checkAlliance(player).then(() => ({ ok: true }), e => ({ message: e.message })).then(verdict => {
        verdicts.set(key, verdict);
        for (const fn of [...gateListeners]) { try { fn(); } catch (e) { console.error('[irish-tools]', e); } }
      });
    }
    return verdicts.get(key);
  }

  /** Calls fn() when the alliance answers for a player. */
  function onGate(fn) { gateListeners.add(fn); }

  return { me, effects, fromBefore, equipped, INVENTORIES, inventory, gate, onGate };
})();
