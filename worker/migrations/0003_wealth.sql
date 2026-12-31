-- What the alliance's players are worth, one reading a player and UTC day.
-- The key is the only index: a second one would double the rows written.
CREATE TABLE wealth_snapshots (
  user_id    TEXT NOT NULL,
  day        TEXT NOT NULL,     -- UTC: 2026-12-31
  t          TEXT NOT NULL,     -- ISO 8601, within the day; the latest reading of a day is kept
  total      REAL NOT NULL,
  companies  REAL,              -- null where the game gave no figure
  items      REAL,
  money      REAL,
  equipments REAL,
  weapons    REAL,
  PRIMARY KEY (user_id, day)
) WITHOUT ROWID;

-- Every player seen in the alliance. A player who leaves keeps their row and
-- their readings. The ones to read on a day are those with it as listed_day
-- and no reading for it yet.
CREATE TABLE wealth_players (
  user_id    TEXT PRIMARY KEY,
  username   TEXT,              -- as of the last reading, null before the first
  listed_day TEXT               -- the last day they were to be read
) WITHOUT ROWID;

-- One row per day, written once its players are listed.
CREATE TABLE wealth_days (
  day       TEXT PRIMARY KEY,
  players   INTEGER NOT NULL,   -- how many were listed
  listed_at TEXT NOT NULL,      -- ISO 8601
  done_at   TEXT                -- ISO 8601, when nobody was left to read
) WITHOUT ROWID;
