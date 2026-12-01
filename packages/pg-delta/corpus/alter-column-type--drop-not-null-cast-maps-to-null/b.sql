-- The retype's user-defined cast maps the legacy sentinel -1 to NULL, so NOT
-- NULL must be dropped before the column is rewritten.
CREATE TYPE legacy AS (v int);
CREATE FUNCTION legacy_to_int(legacy) RETURNS integer LANGUAGE sql IMMUTABLE
  AS $f$SELECT NULLIF(($1).v, -1)$f$;
CREATE FUNCTION int_to_legacy(integer) RETURNS legacy LANGUAGE sql IMMUTABLE
  AS $f$SELECT ROW(coalesce($1, -1))::public.legacy$f$;
CREATE CAST (legacy AS integer) WITH FUNCTION legacy_to_int(legacy);
CREATE CAST (integer AS legacy) WITH FUNCTION int_to_legacy(integer);
CREATE TABLE t (id int, c integer);
