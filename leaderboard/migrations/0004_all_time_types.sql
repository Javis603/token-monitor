-- All-time tokens by type of devices whose days lost them, as JSON: { source: [tokens,
-- output, cache read, cache write, unclassified] }. Only the personal page reads it.
ALTER TABLE accounts ADD COLUMN all_time TEXT NOT NULL DEFAULT '{}';
