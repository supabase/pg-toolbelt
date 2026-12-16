-- The enum loses a label (rebuilt in place) and the function computing the
-- STORED column of that enum is replaced (a parameter rename).
CREATE TYPE mood AS ENUM ('sad', 'happy');
CREATE FUNCTION to_mood(y int) RETURNS mood LANGUAGE sql IMMUTABLE
  AS $f$SELECT CASE WHEN y > 0 THEN 'happy'::mood ELSE 'sad'::mood END$f$;
CREATE TABLE t (id int, m mood GENERATED ALWAYS AS (to_mood(id)) STORED);
