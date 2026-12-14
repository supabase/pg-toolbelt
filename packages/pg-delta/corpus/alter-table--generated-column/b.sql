-- calculations changes its generated expression (multiply instead of add);
-- users gains generated full_name; drops.c, retypes.g (also retyped) and
-- recollates.g (its input column recollated) become plain via DROP EXPRESSION;
-- retypes/recollates guard ordering and USING only, not values (unseeded);
-- the foreign table ft.g becomes plain too
CREATE SCHEMA test_schema;

CREATE TABLE test_schema.calculations (
  id integer NOT NULL,
  value_a numeric NOT NULL,
  value_b numeric NOT NULL,
  computed numeric GENERATED ALWAYS AS (value_a * value_b) STORED
);

CREATE TABLE test_schema.users (
  id integer NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  full_name text GENERATED ALWAYS AS (first_name || ' ' || last_name) STORED
);

CREATE TABLE test_schema.drops (
  a integer,
  c integer
);

CREATE TABLE test_schema.retypes (
  a integer,
  g integer
);

CREATE TABLE test_schema.recollates (
  a text COLLATE "POSIX",
  g text
);

CREATE FOREIGN DATA WRAPPER gen_fdw;
CREATE SERVER gen_server FOREIGN DATA WRAPPER gen_fdw;
CREATE FOREIGN TABLE test_schema.ft (
  a integer,
  g integer
) SERVER gen_server;
