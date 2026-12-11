CREATE FUNCTION add_int(acc int, x int) RETURNS int LANGUAGE sql IMMUTABLE AS $f$SELECT acc + x$f$;
CREATE AGGREGATE total(int) (SFUNC = add_int, STYPE = int, INITCOND = '0');
