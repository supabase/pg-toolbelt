-- The generated column uses a re-created collation and calls a function that
-- is replaced (a parameter rename cannot be done in place).
CREATE COLLATION co (locale = 'POSIX');
CREATE FUNCTION norm(y text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$SELECT lower(y)$f$;
CREATE TABLE t (id int, raw text, g text GENERATED ALWAYS AS (norm(raw COLLATE co)) STORED);
