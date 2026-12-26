-- Each page covers a range of GitHub ids, starting with its smallest member.
-- Each value maps a GitHub id to eight ranks. SQLite JSONB avoids reparsing
-- the whole page for each followed account.
CREATE TABLE rank_index (
  first_id INTEGER PRIMARY KEY,
  ranks BLOB NOT NULL
);
