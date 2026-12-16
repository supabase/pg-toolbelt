CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
CREATE TABLE t (id int, status text COLLATE ci CHECK (status IN ('open', 'closed')));
