-- Game API tokens lent by players, one row per token. Where the game names a
-- token's owner, that player holds one row: lending again replaces the token.
-- A token whose owner the game can't name is a row of its own, without one.
-- The token itself is stored encrypted; its hash is the row's key and finds a
-- row from a pasted token without decrypting anything.
CREATE TABLE pool_tokens (
  token_hash TEXT PRIMARY KEY,            -- SHA-256 of the token, hex
  user_id    TEXT UNIQUE,                 -- the game's id of the token's owner, null when unknown
  username   TEXT,                        -- as of the last check, null when unknown; display only
  token_enc  TEXT NOT NULL,               -- AES-GCM, base64 of iv + ciphertext
  token_tail TEXT NOT NULL,               -- its last 4 characters
  premium    INTEGER NOT NULL DEFAULT 0,  -- the owner's account has Premium (0 when unknown)
  listed     INTEGER NOT NULL DEFAULT 0,  -- the owner agreed to be named
  added_at   TEXT NOT NULL,               -- ISO 8601, kept when a token is replaced
  checked_at TEXT NOT NULL                -- ISO 8601, last time the game confirmed it
);
