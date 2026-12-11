CREATE TYPE mood AS ENUM ('sad', 'happy', 'gone');
CREATE FUNCTION to_mood(x int) RETURNS mood LANGUAGE sql IMMUTABLE
  AS $f$SELECT CASE WHEN x > 0 THEN 'happy'::mood ELSE 'sad'::mood END$f$;
CREATE TABLE t (id int, m mood GENERATED ALWAYS AS (to_mood(id)) STORED);
