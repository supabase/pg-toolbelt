-- The case-insensitive collation is re-created under a CHECK constraint.
-- 'OPEN' satisfies the CHECK in both states, but not under a case-sensitive
-- collation in between.
CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level1', deterministic = false);
CREATE TABLE t (id int, status text COLLATE ci CHECK (status IN ('open', 'closed')));
