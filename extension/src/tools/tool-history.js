/*
 *  THE PLAYER'S TOOLS
 *  The tools a player owns are not in the part of the game's API the
 *  tools may ask: they are read from the account's transaction log
 *  (EmployeeTeam.toolLog). The log doesn't say when a tool has worn
 *  out, so the game's own list is kept too, whenever the game loads it for
 *  itself (it does as a tool window opens). Employee
 *  Training's view and the Fighting Build's both need them, so they share
 *  one read per account. What was read is kept between visits with the
 *  extension, not in the game's storage, and the model worker says which
 *  items are tools.
 *
 *    read(userId)    { rows, complete, at, mine, held }, for the player playing, or null
 *                    when nothing could be read. `mine`: the game's list,
 *                    { at, tools }, or null when it was never seen.
 *                    `held`: the companies where a slot is kept for a hire (Guide)
 *    usable(data)    the ids in the game's list, as it loads it, of tools
 *                    with some use left: a worn-out one stays listed, with
 *                    none, until it is dismantled
 *    gone(id)        a tool the game's tool window doesn't have: left out of
 *                    every read until the game lists it as usable
 *
 *  The site can't see the game's list: the extension's script there reads
 *  `tools-mine` and `tools-gone` among the settings and passes it on.
 */
const ToolHistory = (() => {
  const reads = new Map();

  // --- The game's own list ---

  const MINE = 'tool.getMine', keyOf = () => `tools-mine:${Player.me()?._id}`, goneOf = () => `tools-gone:${Player.me()?._id}`;
  // Those in store and those in use, with only what is needed of each.
  const toolsIn = data => [...(data?.free || []).map(tool => ({ tool, used: false })), ...(data?.equipped || []).map(x => ({ tool: x?.tool, used: true }))].filter(({ tool: t }) => t?._id && t.code)
    .map(({ tool: t, used }) => ({ _id: String(t._id), code: String(t.code), skills: { production: t.skills?.production }, state: t.state, maxState: t.maxState, used }));
  const usable = data => toolsIn(data).filter(t => t.state > 0).map(t => t._id);
  function gone(id) {
    const ids = Bridge.get(goneOf(), []);
    if (Player.me() && !ids.includes(id)) Bridge.set(goneOf(), [...ids, id].slice(-200));
  }
  GameData.want(MINE);
  GameData.onChange((names, answers) => {
    const { data, at } = answers[names.lastIndexOf(MINE)] || {};
    if (!Array.isArray(data?.free) || !Player.me()) return;
    Bridge.set(keyOf(), { at, tools: toolsIn(data) });
    const have = usable(data), ids = Bridge.get(goneOf(), []), left = ids.filter(id => !have.includes(id));
    if (left.length < ids.length) Bridge.set(goneOf(), left);
  });

  // What is kept of it, less the tools found gone since; null when it was never seen.
  function listed() {
    const mine = Player.me() && Bridge.get(keyOf(), null), lost = Bridge.get(goneOf(), []);
    return mine ? { ...mine, tools: mine.tools.filter(t => !lost.includes(t._id)) } : null;
  }

  // --- The log ---

  async function start(userId) {
    try {
      const { rows, complete, at } = await EmployeeTeam.toolLog(userId, { toolCodes: ModelWorker.toolCodes, load: key => Bridge.get(key, null), save: Bridge.set });
      return { rows, complete, at };
    } catch (e) { console.warn('[irish-tools] tool history failed', e); return null; }
  }

  function read(userId) {
    if (!reads.has(userId)) reads.set(userId, start(userId).finally(() => reads.delete(userId)));
    return reads.get(userId).then(log => {
      const mine = listed(), lost = new Set(Bridge.get(goneOf(), []));
      if (!log && !mine) return null;
      return { complete: false, at: Date.now(), ...log, rows: (log?.rows || []).filter(x => !lost.has(x?.item?._id)), mine, held: Bridge.get(`slots-kept:${userId}`, null)?.companies ?? [] };
    });
  }

  return { read, usable, gone };
})();
