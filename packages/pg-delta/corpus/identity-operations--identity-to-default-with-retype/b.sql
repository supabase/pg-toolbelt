-- The identity column becomes a nullable integer with a plain default, and
-- back. Forward: DROP IDENTITY runs before the TYPE, SET DEFAULT after it.
-- Reverse: DROP DEFAULT, TYPE, SET NOT NULL, then ADD IDENTITY.
CREATE TABLE t (
  id integer DEFAULT 0,
  label text
);
