-- PG 18 casts a jsonb null to SQL NULL, so NOT NULL must be dropped before
-- the column is rewritten. There is no integer -> jsonb cast to go back.
CREATE TABLE t (id int, v integer);
