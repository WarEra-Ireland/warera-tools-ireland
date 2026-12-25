/*
 *  THE PLAYER'S TOOLS
 *  The tools a player owns are not in the part of the game's API the
 *  tools may ask: they are read from the account's transaction log
 *  (EmployeeTeam.readToolLog). The log doesn't say when a tool has worn
 *  out, so the game's own list is kept too, whenever the game loads it for
 *  itself (it does as a tool window opens). Employee
 *  Training's view and the Fighting Build's both need them, so they share
 *  one read per account. What was read is kept between visits with the
 *  extension, not in the game's storage, and the model worker says which
 *  items are tools.
 *
 *    read(userId)    { rows, complete, mine }, for the player playing, or null
 *                    when nothing could be read. `mine`: the game's list,
 *                    { at, tools }, or null when it was never seen
 *    usable(data)    the ids in the game's list, as it loads it, of tools
 *                    with some use left: a worn-out one stays listed, with
 *                    none, until it is dismantled
 *    gone(id)        a tool the game's tool window doesn't have: left out of
 *                    every read until the game lists it as usable
 */
const ToolHistory = (() => {
  const LIST = 'transaction.getPaginatedTransactions';
  const reads = new Map();

  // --- The game's own list ---

  const MINE = 'tool.getMine', keyOf = () => `tools-mine:${Player.me()?._id}`, goneOf = () => `tools-gone:${Player.me()?._id}`;
  // Those in store and those in use, with only what is needed of each.
  const toolsIn = data => [...(data?.free || []), ...(data?.equipped || []).map(x => x?.tool)].filter(t => t?._id && t.code)
    .map(t => ({ _id: String(t._id), code: String(t.code), skills: { production: t.skills?.production }, state: t.state, maxState: t.maxState }));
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

  // --- The log ---

  async function start(userId) {
    const key = `tr-tool-log-v1:${userId}`;
    let saved = null;
    try { saved = JSON.parse(Bridge.get(key, null) || 'null'); } catch { /* unreadable: start again */ }
    try {
      const { rows, complete, error, sliceError } = await EmployeeTeam.readToolLog({ saved, toolCodes: ModelWorker.toolCodes,
        fetchPage: (input, { retry = true } = {}) => trpc(LIST, { userId, limit: 100, ...input }, { retry }),
        // A first read in time slices: one batch a round, no retries (a failed round reads page by page instead).
        fetchPages: inputs => trpcMany(LIST, inputs.map(input => ({ userId, ...input })), { retry: false }),
        save: state => { try { Bridge.set(key, JSON.stringify(state)); } catch { /* storage blocked */ } } });
      if (sliceError) console.warn('[irish-tools] tool history read page by page after a sliced read failed', sliceError);
      if (error) console.warn('[irish-tools] tool history stopped part-way', error);
      return { rows, complete };
    } catch (e) { console.warn('[irish-tools] tool history failed', e); return null; }
  }

  function read(userId) {
    if (!reads.has(userId)) reads.set(userId, start(userId).finally(() => reads.delete(userId)));
    return reads.get(userId).then(log => {
      const mine = Bridge.get(keyOf(), null), lost = new Set(Bridge.get(goneOf(), []));
      if (!log && !mine) return null;
      return { complete: false, ...log, rows: (log?.rows || []).filter(x => !lost.has(x?.item?._id)), mine: mine && { ...mine, tools: mine.tools.filter(t => !lost.has(t._id)) } };
    });
  }

  return { read, usable, gone };
})();
