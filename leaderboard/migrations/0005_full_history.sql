-- Discard unfinished sign-ins. Any device can relay usage, so revoke all
-- upload keys of accounts with a saved or pending history limit.
DELETE FROM keys WHERE account_id IN (
  SELECT id FROM accounts WHERE starts <> '{}'
  UNION
  SELECT account_id FROM keys WHERE json_extract(nullif(choice, ''), '$.since') <> ''
) OR choice <> '';

ALTER TABLE accounts DROP COLUMN starts;
