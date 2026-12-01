-- The aggregate's state function is replaced (a parameter rename cannot be
-- done in place), so the aggregate is rebuilt around it.
CREATE FUNCTION add_int(s int, v int) RETURNS int LANGUAGE sql IMMUTABLE AS $f$SELECT s + v$f$;
CREATE AGGREGATE total(int) (SFUNC = add_int, STYPE = int, INITCOND = '0');
