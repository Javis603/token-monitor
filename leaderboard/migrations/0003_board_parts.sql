-- A page can locate its parts and total the board without decoding the other
-- parts' JSON. Tool and model summaries do not use these columns.
ALTER TABLE boards ADD COLUMN people INTEGER;
ALTER TABLE boards ADD COLUMN tokens INTEGER;
ALTER TABLE boards ADD COLUMN cost INTEGER;
