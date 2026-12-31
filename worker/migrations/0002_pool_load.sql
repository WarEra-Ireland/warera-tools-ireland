-- Requests the proxy sent the game on its pool keys, per minute. Every isolate
-- adds its own count to the minute's row, so a row is the total across them.
-- Rows older than a couple of days are deleted as new ones are written.
CREATE TABLE pool_load (
  minute   TEXT PRIMARY KEY,    -- UTC, to the minute: 2026-11-20T14:07Z
  requests INTEGER NOT NULL
);

-- What the game allows one token a minute, as its rate-limit header last said.
-- One row, so an isolate that has not seen a response yet still has the number.
CREATE TABLE pool_limit (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  requests_per_token INTEGER NOT NULL,
  seen_at            TEXT NOT NULL  -- ISO 8601, last time a response carried it
);
