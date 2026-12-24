-- People are ranked by tokens and by cost. `trend` now ends each day with four ranks,
-- 'date,month by tokens,all by tokens,month by cost,all by cost;', and its last entry is
-- the previous rank, so neither needs a column of its own.
DELETE FROM boards WHERE sort IN ('tokens', 'cost', 'output');
UPDATE accounts SET trend = '';
ALTER TABLE accounts DROP COLUMN day_o;
ALTER TABLE accounts DROP COLUMN week_o;
ALTER TABLE accounts DROP COLUMN month_o;
ALTER TABLE accounts DROP COLUMN all_o;
ALTER TABLE accounts DROP COLUMN prev_month_rank;
ALTER TABLE accounts DROP COLUMN prev_all_rank;
