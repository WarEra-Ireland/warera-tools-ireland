/*
 *  The nightly wealth readings
 *
 *  Once a day the wealth of every citizen of The Emerald Accord's member
 *  countries is read and stored, one reading a player and UTC day. The
 *  figures are the ones the game shows on every profile.
 *
 *  A Cron Trigger starts a run every minute of the day's last hour, and each
 *  run does a small part, since Cloudflare's free plan gives one 10 ms of
 *  processing. The first lists the players; each later one reads some of
 *  those who have no reading for the day yet, until nobody is left. Nothing
 *  is carried from run to run but what is in the database, so whatever a
 *  failed run leaves is taken up by the next.
 *
 *  Only the alliance's id is fixed: a country that joins or leaves needs no
 *  change here. A suspended member counts as outside the alliance.
 *
 *  `wealthRun` is one run, `wealthHistory` what is stored of one player.
 */

export const WEALTH_CRON = '* 23 * * *';

const ALLIANCE_ID = '6a935ce802f2f04bc1213e54'; // The Emerald Accord
const PLAYERS_PER_RUN = 50;
const KEEP_DAYS = 365;
const DAY_MS = 86_400_000;

const LIST_PAGE = 100;
// Pages of one country's list. One request asks for a page of every country.
const MAX_LIST_PAGES = 20;
// Until this minute of the hour a list that failed is asked for again. From
// then on the day goes ahead with the players of the last listing instead.
const LIST_UNTIL_MINUTE = 10;

const FIGURES = ['total', 'companies', 'items', 'money', 'equipments', 'weapons'];

/*
 *  The statements take their rows as one JSON parameter: D1 allows a
 *  statement 100 parameters. An upsert that changes nothing is left out by
 *  its WHERE and costs no written row.
 */
const LIST_PLAYERS = `INSERT INTO wealth_players (user_id, listed_day)
  SELECT value, ?2 FROM json_each(?1) WHERE true
  ON CONFLICT (user_id) DO UPDATE SET listed_day = excluded.listed_day
  WHERE wealth_players.listed_day IS NOT excluded.listed_day`;

const LIST_AS_LAST_TIME = `UPDATE wealth_players SET listed_day = ?1
  WHERE listed_day = (SELECT max(day) FROM wealth_days WHERE day < ?1)`;

// Without anyone listed there is no row, and the next run lists again.
const START_DAY = `INSERT INTO wealth_days (day, players, listed_at)
  SELECT ?1, count(*), ?2 FROM wealth_players WHERE listed_day = ?1 HAVING count(*) > 0
  ON CONFLICT (day) DO NOTHING`;

const FORGET_OLD = 'DELETE FROM wealth_snapshots WHERE day < ?';

// In random order, so that players the game keeps failing on can't fill
// every run and hold up the others.
const UNREAD = `SELECT user_id FROM wealth_players AS p
  WHERE listed_day = ?1
    AND NOT EXISTS (SELECT 1 FROM wealth_snapshots AS s WHERE s.user_id = p.user_id AND s.day = ?1)
  ORDER BY random() LIMIT ?2`;

const SAVE_READINGS = `INSERT INTO wealth_snapshots (user_id, day, t, ${FIGURES.join(', ')})
  SELECT value ->> 0, ?2, ?3, ${FIGURES.map((_, i) => `value ->> ${i + 2}`).join(', ')} FROM json_each(?1) WHERE true
  ON CONFLICT (user_id, day) DO UPDATE SET t = excluded.t, ${FIGURES.map(f => `${f} = excluded.${f}`).join(', ')}
  WHERE excluded.t > wealth_snapshots.t`;

const SAVE_NAMES = `INSERT INTO wealth_players (user_id, username)
  SELECT value ->> 0, value ->> 1 FROM json_each(?1) WHERE value ->> 1 IS NOT NULL
  ON CONFLICT (user_id) DO UPDATE SET username = excluded.username
  WHERE wealth_players.username IS NOT excluded.username`;

// Players the game has no wealth for: not to be asked about again that day.
const UNLIST = `UPDATE wealth_players SET listed_day = NULL
  WHERE user_id IN (SELECT value FROM json_each(?1))`;

const dayOf = ms => new Date(ms).toISOString().slice(0, 10);

/*
 *  One query for many inputs of one procedure, as one request. The answers in
 *  the inputs' order, undefined for one the game failed on. Throws when the
 *  whole request failed.
 */
async function askMany(ask, procedure, inputs) {
  const names = inputs.map(() => procedure).join(',');
  const items = await ask(`/${names}`, `?batch=1&input=${encodeURIComponent(JSON.stringify({ ...inputs }))}`);
  if (!Array.isArray(items)) throw new Error(`${procedure}: the answer is not a list`);
  return inputs.map((_, i) => items[i]?.result?.data);
}

// The citizens of the member countries, and whether that is all of them.
async function citizens(ask) {
  const ids = new Set();
  const [alliance] = await askMany(ask, 'alliance.getById', [{ allianceId: ALLIANCE_ID }]);
  const members = Array.isArray(alliance?.memberCountries) ? alliance.memberCountries : [];
  let pages = members.filter(m => m?.country && !m.suspended)
    .map(m => ({ countryId: m.country, limit: LIST_PAGE }));
  let complete = pages.length > 0;

  for (let page = 0; pages.length; page++) {
    if (page === MAX_LIST_PAGES) return { ids, complete: false };
    let answers;
    try {
      answers = await askMany(ask, 'user.getUsersByCountry', pages);
    } catch {
      return { ids, complete: false };
    }
    const next = [];
    answers.forEach((answer, i) => {
      if (!Array.isArray(answer?.items)) {
        complete = false;
        return;
      }
      for (const citizen of answer.items) if (citizen?._id) ids.add(citizen._id);
      if (answer.nextCursor && answer.items.length) next.push({ ...pages[i], cursor: answer.nextCursor });
    });
    pages = next;
  }
  return { ids, complete };
}

async function listPlayers(db, day, at, ask) {
  let found = { ids: new Set(), complete: false };
  try {
    found = await citizens(ask);
  } catch (err) {
    console.error(`wealth: the alliance could not be read: ${err.message}`);
  }
  const { ids, complete } = found;
  const goAhead = complete || new Date(at).getUTCMinutes() >= LIST_UNTIL_MINUTE;
  if (!complete) console.error(`wealth: ${ids.size} players listed, some lists are missing${goAhead ? ', the last listing is used for them' : ''}`);

  const writes = [];
  if (ids.size) writes.push(db.prepare(LIST_PLAYERS).bind(JSON.stringify([...ids]), day));
  if (goAhead) {
    if (!complete) writes.push(db.prepare(LIST_AS_LAST_TIME).bind(day));
    writes.push(
      db.prepare(START_DAY).bind(day, new Date(at).toISOString()),
      db.prepare(FORGET_OLD).bind(dayOf(at - KEEP_DAYS * DAY_MS)),
    );
  }
  if (writes.length) await db.batch(writes);
}

const rounded = value => (Number.isFinite(value) ? Math.round(value * 100) / 100 : null);

async function readPlayers(db, day, at, ask) {
  const { results } = await db.prepare(UNREAD).bind(day, PLAYERS_PER_RUN).all();
  if (!results.length) {
    await db.prepare('UPDATE wealth_days SET done_at = ? WHERE day = ?').bind(new Date(at).toISOString(), day).run();
    return;
  }

  const userIds = results.map(row => row.user_id);
  const players = await askMany(ask, 'user.getUserById', userIds.map(userId => ({ userId })));
  const readings = [];
  const without = [];
  players.forEach((player, i) => {
    if (!player) return; // the game failed on this one: a later run asks again
    const wealth = player.stats?.wealth;
    if (Number.isFinite(wealth?.total)) {
      readings.push([userIds[i], player.username ?? null, ...FIGURES.map(f => rounded(wealth[f]))]);
    } else {
      without.push(userIds[i]);
    }
  });

  const writes = [];
  if (readings.length) {
    const rows = JSON.stringify(readings);
    writes.push(
      db.prepare(SAVE_READINGS).bind(rows, day, new Date(at).toISOString()),
      db.prepare(SAVE_NAMES).bind(rows),
    );
  }
  if (without.length) writes.push(db.prepare(UNLIST).bind(JSON.stringify(without)));
  if (writes.length) await db.batch(writes);
}

/*
 *  One run. `at` is the moment it was scheduled for, in epoch ms: a run that
 *  starts late, past midnight even, still reads for its own day, and its
 *  readings carry that moment. `ask(path, search)` sends a query to the game
 *  and gives the parsed answer. Throws when the game or the database fails.
 */
export async function wealthRun(env, at, ask) {
  const db = env.DB;
  if (!db) return;
  const day = dayOf(at);
  const state = await db.prepare('SELECT done_at FROM wealth_days WHERE day = ?').bind(day).first();
  if (state?.done_at) return;
  if (state) await readPlayers(db, day, at, ask);
  else await listPlayers(db, day, at, ask);
}

/*
 *  A player's readings, oldest first: { userId, username, snapshots: [{ t,
 *  total, companies, items, money, equipments, weapons }] }. A figure the
 *  game didn't give is left out. Null for a player without a reading. Throws
 *  when the database fails.
 */
export async function wealthHistory(db, userId) {
  const [readings, players] = await db.batch([
    db.prepare(`SELECT t, ${FIGURES.join(', ')} FROM wealth_snapshots WHERE user_id = ? ORDER BY day`).bind(userId),
    db.prepare('SELECT username FROM wealth_players WHERE user_id = ?').bind(userId),
  ]);
  if (!readings.results.length) return null;
  return {
    userId,
    username: players.results[0]?.username ?? null,
    snapshots: readings.results.map(row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null))),
  };
}
