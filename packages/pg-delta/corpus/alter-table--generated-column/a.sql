-- table without generated column (base state)
CREATE SCHEMA test_schema;

CREATE TABLE test_schema.calculations (
  id integer NOT NULL,
  value_a numeric NOT NULL,
  value_b numeric NOT NULL,
  computed numeric GENERATED ALWAYS AS (value_a + value_b) STORED
);

CREATE TABLE test_schema.users (
  id integer NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL
);

CREATE TABLE test_schema.drops (
  a integer,
  c integer GENERATED ALWAYS AS (a + 1) STORED
);

CREATE TABLE test_schema.retypes (
  a integer,
  g text GENERATED ALWAYS AS (a::text) STORED
);

CREATE TABLE test_schema.recollates (
  a text COLLATE "C",
  g text GENERATED ALWAYS AS (a) STORED
);

CREATE FOREIGN DATA WRAPPER gen_fdw;
CREATE SERVER gen_server FOREIGN DATA WRAPPER gen_fdw;
CREATE FOREIGN TABLE test_schema.ft (
  a integer,
  g integer GENERATED ALWAYS AS (a + 1) STORED
) SERVER gen_server;

CREATE TYPE test_schema.separate AS ENUM ('x');
CREATE TYPE test_schema.mood AS ENUM ('a', 'b', 'c');
CREATE TABLE test_schema.moods (
  x integer,
  h test_schema.mood,
  g test_schema.mood GENERATED ALWAYS AS ('a'::test_schema.mood) STORED,
  CHECK (g = h)
);
CREATE VIEW test_schema.moods_v AS SELECT g::text AS g FROM test_schema.moods;
CREATE FUNCTION test_schema.moods_f() RETURNS text LANGUAGE sql
  BEGIN ATOMIC SELECT g::text FROM test_schema.moods LIMIT 1; END;
-- PG14 keeps the expression's dependency on plus_one on the column after
-- DROP EXPRESSION, so dropping plus_one would drop g with it.
CREATE FUNCTION test_schema.plus_one(integer) RETURNS integer
  IMMUTABLE LANGUAGE sql AS 'SELECT $1 + 1';
CREATE TABLE test_schema.pinned (
  a integer,
  g integer GENERATED ALWAYS AS (test_schema.plus_one(a)) STORED
);
CREATE TABLE test_schema.to_mood (
  x integer,
  g text GENERATED ALWAYS AS ('a'::text) STORED
);

CREATE TABLE test_schema.new_default (
  id integer,
  g text GENERATED ALWAYS AS ('one'::text) STORED
);

CREATE COLLATION test_schema.co (provider = libc, locale = 'C');
CREATE TABLE test_schema.collated (
  a text,
  g text COLLATE test_schema.co GENERATED ALWAYS AS (a) STORED
);

CREATE TYPE test_schema.flag AS ENUM ('x', 'y');
CREATE TYPE test_schema.result AS ENUM ('one', 'two');
CREATE TABLE test_schema.to_enum (
  a test_schema.flag,
  g integer GENERATED ALWAYS AS (
    CASE WHEN a = 'x'::test_schema.flag THEN 1 ELSE 2 END
  ) STORED
);

CREATE TABLE test_schema.e_parent1 (
  a integer,
  g integer GENERATED ALWAYS AS (a + 1) STORED
);
CREATE TABLE test_schema.e_parent2 (
  a integer,
  g integer GENERATED ALWAYS AS (a + 2) STORED
);
CREATE TABLE test_schema.e_mid1 () INHERITS (test_schema.e_parent1);
CREATE TABLE test_schema.e_mid2 () INHERITS (test_schema.e_parent2);

CREATE TABLE test_schema.parts (
  a integer,
  g integer GENERATED ALWAYS AS (a + 1) STORED
) PARTITION BY RANGE (a);
CREATE TABLE test_schema.parts_1 PARTITION OF test_schema.parts
  FOR VALUES FROM (0) TO (100);

CREATE TABLE test_schema.gp_root (keep integer, a integer);
CREATE TABLE test_schema.gp_mid () INHERITS (test_schema.gp_root);
CREATE TABLE test_schema.gp_leaf (
  g integer GENERATED ALWAYS AS (a + 1) STORED
) INHERITS (test_schema.gp_mid);
