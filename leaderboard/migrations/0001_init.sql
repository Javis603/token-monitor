-- One row per GitHub account. Period columns let one table scan build every board,
-- and `rev` guards concurrent uploads (see upload.js).
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,              -- GitHub numeric id, stable across renames
  login TEXT NOT NULL,
  login_key TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  name_key TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  signed_in_at INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'review', 'hidden')),
  reasons TEXT NOT NULL DEFAULT '[]',
  cleared TEXT NOT NULL DEFAULT '[]',
  utc_offset INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  show_live INTEGER NOT NULL DEFAULT 0,
  live_at INTEGER NOT NULL DEFAULT 0,
  live_tool TEXT NOT NULL DEFAULT '',
  day_key TEXT NOT NULL DEFAULT '',
  day_t INTEGER NOT NULL DEFAULT 0, day_c INTEGER NOT NULL DEFAULT 0, day_u INTEGER NOT NULL DEFAULT 0,
  week_key TEXT NOT NULL DEFAULT '',
  week_t INTEGER NOT NULL DEFAULT 0, week_c INTEGER NOT NULL DEFAULT 0, week_u INTEGER NOT NULL DEFAULT 0,
  month_key TEXT NOT NULL DEFAULT '',
  month_t INTEGER NOT NULL DEFAULT 0, month_c INTEGER NOT NULL DEFAULT 0, month_u INTEGER NOT NULL DEFAULT 0,
  all_t INTEGER NOT NULL DEFAULT 0, all_c INTEGER NOT NULL DEFAULT 0, all_u INTEGER NOT NULL DEFAULT 0,
  by_month TEXT NOT NULL DEFAULT '{}',
  recent TEXT NOT NULL DEFAULT '{}',
  price_rev TEXT NOT NULL DEFAULT '',
  upload_log TEXT NOT NULL DEFAULT '[]',
  uploads_day TEXT NOT NULL DEFAULT '',
  uploads_n INTEGER NOT NULL DEFAULT 0,
  -- How each day ended: 'date,month by tokens,all by tokens,month by cost,all by cost;'
  trend TEXT NOT NULL DEFAULT '',
  -- All-time tokens by type of devices whose days lost them, as JSON: { source: [tokens,
  -- output, cache read, cache write, unclassified] }. Only the personal page reads it.
  all_time TEXT NOT NULL DEFAULT '{}',
  -- The devices this person left out, as JSON
  left_out TEXT NOT NULL DEFAULT '[]',
  reported INTEGER NOT NULL DEFAULT 0  -- 1 once the maintainer was told that it waits for review
);
CREATE INDEX accounts_login ON accounts (login_key);
CREATE INDEX accounts_name ON accounts (name_key);

-- One row per account, source device and month. `data` maps day of month to
-- [tools, models] number arrays (see usage.js).
CREATE TABLE usage (
  account_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  month TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (account_id, month, source)
) WITHOUT ROWID;

-- Upload-only keys, one per signed-in device. Only the hash is stored.
CREATE TABLE keys (
  hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- What was chosen while signing in, as JSON. Empty once the App has used the key.
  choice TEXT NOT NULL DEFAULT ''
) WITHOUT ROWID;
CREATE INDEX keys_account ON keys (account_id);

-- One-time codes that carry a finished browser sign-in back to the App.
CREATE TABLE logins (
  code_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  source TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE boards (
  key TEXT NOT NULL,
  sort TEXT NOT NULL,
  built_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (key, sort)
) WITHOUT ROWID;

-- Accounts the maintainer hid stay hidden after deleting and rejoining.
CREATE TABLE bans (id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

-- One row: the price list from the last daily update, in the shape of src/prices.json
-- plus `held`. Deleting it goes back to the deployed list.
CREATE TABLE prices (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  updated TEXT NOT NULL,
  data TEXT NOT NULL
);
