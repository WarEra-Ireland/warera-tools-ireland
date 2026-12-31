/*
 *  THE PLAYERS READ
 *  What the tools know of other players: their health and food, a pill's
 *  effects, what they fight with, their build and their worth, from every
 *  record of a player the game loads and those the tools read themselves.
 *  Shared by all the marks of one page and kept from page to page in this
 *  tab: readings and what follows from them, never a whole record.
 *
 *    get(id)      { user, at, source ('game', or who read it) } or null
 *    fresh(id)    the same, while it is under half a minute old
 *    read(ids)    asks the tools' server for these; nothing else here does
 *    onChange(fn) after a reading came in, or the player's own bars moved
 */
const Players = (() => {
  const players = new Map(), listeners = [], TTL = 30000;
  // Room for everyone in the largest battles.
  const KEPT = 6000;
  const tell = () => { for (const fn of listeners) fn(); };

  function barsOf(user) {
    const skills = {};
    for (const key of ['health', 'hunger']) {
      const { currentBarValue, total } = user?.skills?.[key] || {};
      if (!Number.isFinite(currentBarValue) || !Number.isFinite(total) || total <= 0) return null;
      skills[key] = { currentBarValue, total };
    }
    return skills;
  }
  // The player's own bars in the game's own copy, which moves as they fight and eat; null where that isn't followed, and for anyone else.
  const ownBars = id => id === Player.me()?._id && GameData.isLive('user.getMe') ? barsOf(GameData.get('user.getMe')) : null;
  // A lite profile without skills cannot erase an earlier reading. The time is that of the observation, even on a cache hit.
  function remember(user, at, source) {
    if (!user?._id || players.get(user._id)?.at > at) return;
    const skills = barsOf(user) && (ownBars(user._id) ?? barsOf(user));
    if (!skills) return;
    // Not every record of the game's carries their worth: then it is as last read.
    const had = players.get(user._id)?.user, worth = user.stats?.wealth;
    players.delete(user._id);
    players.set(user._id, { user: { _id: user._id, username: user.username, skills,
      buffs: { buffEndAt: user.buffs?.buffEndAt, debuffEndAt: user.buffs?.debuffEndAt },
      fight: DamageRules.fighter(user, at), country: user.country, mu: user.mu, wealth: user.rankings?.userWealth?.value ?? had?.wealth,
      // Their coins and what all their gear is worth, as the game last worked them out.
      cash: worth?.money ?? had?.cash, gearValue: worth ? (worth.weapons || 0) + (worth.equipments || 0) : had?.gearValue || 0,
      build: skillBuild(user.skills).kind, lastReset: user.dates ? user.dates.lastSkillsResetAt ?? null : undefined }, at, source });
    if (players.size > KEPT) players.delete(players.keys().next().value);
  }
  // A meal or a hit moves the bars and nothing else of what was read, nor when it was.
  function moved(user) {
    const had = players.get(user?._id), skills = barsOf(user);
    if (had && skills) had.user = { ...had.user, skills };
  }
  const get = id => players.get(id) ?? null;
  const fresh = (id, now = Date.now()) => {
    const saved = players.get(id);
    return saved && now - saved.at < TTL ? saved : null;
  };
  /** Reads these players' records: a map of those that came back, by id. */
  async function read(ids, source, options) {
    const at = Date.now(), got = new Map();
    const users = await trpcManyValues('user.getUserById', ids.map(userId => ({ userId })), { fresh: true, ...options });
    users.forEach((user, i) => {
      if (user?._id !== ids[i]) return;
      remember(user, at, source);
      got.set(user._id, user);
    });
    tell();
    return got;
  }

  /** What the game itself loaded in the last minute under this name, or null. */
  const loaded = name => Date.now() - GameData.at(name) < 60000 ? GameData.get(name) : null;

  const PROFILES = new Set(['user.getMe', 'user.getUserById', 'user.getUserLite']);
  for (const name of PROFILES) GameData.want(name);
  GameData.onChange((names, answers) => {
    let some = false;
    names.forEach((name, i) => {
      if (!PROFILES.has(name)) return;
      some = true;
      if (answers[i].inPlace) moved(answers[i].data); else remember(answers[i].data, answers[i].at, 'game');
    });
    if (some) tell();
  });

  return { get, fresh, remember, read, ownBars, loaded, onChange: fn => { listeners.push(fn); } };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Players;
