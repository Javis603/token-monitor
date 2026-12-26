-- A page can locate its parts and total the board without decoding the other
-- parts' JSON. Tool and model summaries do not use these columns.
ALTER TABLE boards ADD COLUMN people INTEGER;
ALTER TABLE boards ADD COLUMN tokens INTEGER;
ALTER TABLE boards ADD COLUMN cost INTEGER;

-- A writer unaware of parts can insert an unnumbered ranking, or remove
-- someone from a numbered part without decrementing its count. Invalidate
-- the whole publication even if the two builds have the same timestamp.
CREATE TRIGGER invalidate_unnumbered_ranking AFTER INSERT ON boards
WHEN NEW.sort IN ('tokens', 'cost') AND instr(NEW.key, ':') = 0
BEGIN
  DELETE FROM meta WHERE key = 'board_format';
END;

CREATE TRIGGER invalidate_uncounted_edit AFTER UPDATE OF data ON boards
WHEN NEW.sort IN ('tokens', 'cost') AND NEW.people IS OLD.people AND NEW.built_at = OLD.built_at
BEGIN
  DELETE FROM meta WHERE key = 'board_format';
END;
