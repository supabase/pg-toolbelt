CREATE TYPE mood AS ENUM ('sad', 'happy', 'gone');
CREATE FUNCTION pick(mood, mood) RETURNS mood LANGUAGE sql IMMUTABLE AS $f$SELECT $2$f$;
CREATE AGGREGATE last_mood(mood) (SFUNC = pick, STYPE = mood);
