/*
 *  THE PLAYER'S TOOL HISTORY
 *  The tools a player owns are not in the game's API: they are read from
 *  the account's transaction log (EmployeeTeam.readToolLog). Employee
 *  Training's view and the Fighting Build's both need them, so they share
 *  one read per account. What was read is kept between visits with the
 *  extension, not in the game's storage, and the model worker says which
 *  items are tools.
 *
 *    read(userId)    { rows, complete }, or null when nothing could be read
 */
const ToolHistory = (() => {
  const LIST = 'transaction.getPaginatedTransactions';
  const reads = new Map();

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
    return reads.get(userId);
  }

  return { read };
})();
