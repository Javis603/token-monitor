-- 1 once the maintainer was told that this account waits for review.
ALTER TABLE accounts ADD COLUMN reported INTEGER NOT NULL DEFAULT 0;
