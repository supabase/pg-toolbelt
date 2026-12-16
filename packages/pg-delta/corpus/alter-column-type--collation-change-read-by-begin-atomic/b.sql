-- A SQL-standard body records a dependency on the column it reads, which
-- blocks ALTER COLUMN ... TYPE ... COLLATE while the function exists.
CREATE TABLE t (id int, v text COLLATE "POSIX");
CREATE FUNCTION f() RETURNS text LANGUAGE sql
  BEGIN ATOMIC SELECT min(v) FROM t; END;
