CREATE TABLE t (
  id integer PRIMARY KEY,
  c1 text COLLATE "C",
  c2 varchar(10)
);
CREATE INDEX t_c1_idx ON t (c1);
CREATE VIEW v AS SELECT id, c1 FROM t;
