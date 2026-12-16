-- Collation-only changes stay in place (ALTER COLUMN ... TYPE <same type>
-- COLLATE ...), so the rows survive. c2 goes from the type's default
-- collation to an explicit one; the reverse resets it.
CREATE TABLE t (
  id integer PRIMARY KEY,
  c1 text COLLATE "POSIX",
  c2 varchar(10) COLLATE "C"
);
CREATE INDEX t_c1_idx ON t (c1);
CREATE VIEW v AS SELECT id, c1 FROM t;
