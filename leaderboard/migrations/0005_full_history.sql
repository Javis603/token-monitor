-- All devices can relay usage. Require a fresh sign-in on the whole account
-- before sharing more history than anyone agreed to in the preview builds.
DELETE FROM keys WHERE account_id IN (
  SELECT id FROM accounts WHERE starts <> '{}'
  UNION
  SELECT account_id FROM keys WHERE json_extract(nullif(choice, ''), '$.since') <> ''
);

-- Migrations run before deployment. The running Worker still reads this column.
UPDATE accounts SET starts = '{}' WHERE starts <> '{}';
