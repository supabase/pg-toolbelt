CREATE COLLATION co (locale = 'C');
CREATE FUNCTION norm(x text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$SELECT lower(x)$f$;
CREATE TABLE t (id int, raw text, g text GENERATED ALWAYS AS (norm(raw COLLATE co)) STORED);
