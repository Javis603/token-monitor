-- The first day that counts for devices that signed in without past usage, as JSON:
-- { source: 'YYYY-MM-DD' }. It outlives the sign-in, for what other devices send later.
ALTER TABLE accounts ADD COLUMN starts TEXT NOT NULL DEFAULT '{}';
