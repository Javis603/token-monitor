-- Figures of the local day before day_key. Once that day is over and nobody has uploaded since,
-- yesterday is in the day columns instead.
ALTER TABLE accounts ADD COLUMN yday_key TEXT NOT NULL DEFAULT '';
ALTER TABLE accounts ADD COLUMN yday_t INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN yday_c INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN yday_u INTEGER NOT NULL DEFAULT 0;
