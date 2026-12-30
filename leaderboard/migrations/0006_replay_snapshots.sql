-- Last 13 daily closes: [UTC date, month tokens, month micro-USD, all tokens, all micro-USD].
-- Existing ranks have no recorded amounts. Today's figures come from the published board.
ALTER TABLE accounts ADD COLUMN replay_snapshots TEXT NOT NULL DEFAULT '[]';
