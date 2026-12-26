-- Each page covers a range of GitHub ids, starting with its smallest member.
-- Each value maps a GitHub id to eight ranks. SQLite JSONB avoids reparsing
-- the whole page for each followed account.
CREATE TABLE rank_index (
  first_id INTEGER PRIMARY KEY,
  ranks BLOB NOT NULL
);

-- Even the first publication can have scanned an account before it is
-- deleted. Invalidate that scan whether or not an index entry exists yet.
CREATE TRIGGER count_account_deletion AFTER DELETE ON accounts
BEGIN
  INSERT INTO meta (key, value) VALUES ('removals', 1)
    ON CONFLICT (key) DO UPDATE SET value = value + 1;
END;

-- Normally the deletion batch erases the index entry first. If a writer
-- deletes the account alone, discard the derived index rather than retain
-- the id or serve a partial index before the next publication.
CREATE TRIGGER invalidate_orphaned_ranks AFTER DELETE ON accounts
WHEN EXISTS (
  SELECT 1 FROM rank_index
  WHERE first_id = (SELECT max(first_id) FROM rank_index WHERE first_id <= OLD.id)
    AND json_type(ranks, '$."' || OLD.id || '"') IS NOT NULL
)
BEGIN
  DELETE FROM rank_index;
  DELETE FROM meta WHERE key = 'board_format';
END;
