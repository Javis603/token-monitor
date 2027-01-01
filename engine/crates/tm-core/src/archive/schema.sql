-- One source file. size and modified_ms describe the last read that was
-- allowed to correct the archive, and stay NULL until there is one.
CREATE TABLE source (
  id          INTEGER PRIMARY KEY,
  client      TEXT NOT NULL,
  key         TEXT NOT NULL,
  size        INTEGER,
  modified_ms INTEGER,
  UNIQUE (client, key)
) STRICT;

-- The smallest correctable piece of usage. tokens and messages repeat the sum
-- of its facts so an unchanged unit is recognised without reading them.
CREATE TABLE unit (
  id         INTEGER PRIMARY KEY,
  client     TEXT NOT NULL,
  key        TEXT NOT NULL,
  source     INTEGER REFERENCES source (id),
  zone       TEXT NOT NULL,
  tokens     INTEGER NOT NULL,
  messages   INTEGER NOT NULL,
  unpriced   INTEGER NOT NULL,
  usage_hash INTEGER NOT NULL,
  price_hash INTEGER NOT NULL,
  -- 1 when input may also count tokens that are in a cache column. See facts.rs.
  whole_prompt INTEGER NOT NULL DEFAULT 0 CHECK (whole_prompt IN (0, 1)),
  UNIQUE (client, key)
) STRICT;

-- Interned attribution. An empty session or project means unattributed.
CREATE TABLE scope (
  id       INTEGER PRIMARY KEY,
  client   TEXT NOT NULL,
  model    TEXT NOT NULL,
  provider TEXT NOT NULL,
  session  TEXT NOT NULL,
  project  TEXT NOT NULL,
  UNIQUE (client, model, provider, session, project)
) STRICT;

CREATE TABLE project (
  key   TEXT PRIMARY KEY,
  label TEXT NOT NULL
) STRICT, WITHOUT ROWID;

-- Clustered by day so a date range reads only its own rows, already grouped.
CREATE TABLE fact (
  day            TEXT NOT NULL CHECK (length(day) = 10),
  scope          INTEGER NOT NULL REFERENCES scope (id),
  unit           INTEGER NOT NULL REFERENCES unit (id),
  input          INTEGER NOT NULL CHECK (input >= 0),
  output         INTEGER NOT NULL CHECK (output >= 0),
  cache_read     INTEGER NOT NULL CHECK (cache_read >= 0),
  cache_write    INTEGER NOT NULL CHECK (cache_write >= 0),
  cache_write_1h INTEGER NOT NULL CHECK (cache_write_1h BETWEEN 0 AND cache_write),
  reasoning      INTEGER NOT NULL CHECK (reasoning >= 0),
  messages       INTEGER NOT NULL CHECK (messages >= 0),
  cost           REAL NOT NULL CHECK (cost >= 0),
  unpriced       INTEGER NOT NULL CHECK (unpriced >= 0),
  PRIMARY KEY (day, scope, unit)
) STRICT, WITHOUT ROWID;
CREATE INDEX fact_unit ON fact (unit);

-- Daily totals carried over from the JavaScript archive. See legacy.rs.
CREATE TABLE legacy_floor (
  day         TEXT NOT NULL CHECK (length(day) = 10),
  client      TEXT NOT NULL,
  model       TEXT NOT NULL,
  input       INTEGER NOT NULL CHECK (input >= 0),
  output      INTEGER NOT NULL CHECK (output >= 0),
  cache_read  INTEGER NOT NULL CHECK (cache_read >= 0),
  cache_write INTEGER NOT NULL CHECK (cache_write >= 0),
  reasoning   INTEGER NOT NULL CHECK (reasoning >= 0),
  messages    INTEGER NOT NULL CHECK (messages >= 0),
  cost        REAL NOT NULL CHECK (cost >= 0),
  unpriced    INTEGER NOT NULL CHECK (unpriced >= 0),
  PRIMARY KEY (day, client, model)
) STRICT, WITHOUT ROWID;
