-- calculations changes its generated expression (multiply instead of add);
-- users gains generated full_name. These become plain via DROP EXPRESSION,
-- keeping their values: drops.c, recollates.g (its input column recollated),
-- moods.g (its enum shrinks in the same plan, moods_v is rebuilt around the
-- retype, which casts h and g in one statement for their CHECK), gp_leaf.g
-- (its input column, dropped from the grandparent gp_root, goes after it), e_parent1.g and e_parent2.g
-- (new e_child inherits both, new e_grandchild both through e_mid1/e_mid2),
-- the partitioned parts.g and the foreign ft.g. separate's ADD VALUE commits
-- the plan in more than one transaction.
-- These become plain and are dropped and re-added: retypes.g and to_enum.g
-- (also retyped), new_default.g (retyped to a new enum, with a default),
-- to_mood.g (retyped to the shrinking mood, with a default) and collated.g
-- (explicit collation, which is redefined). recollates and collated are
-- unseeded.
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

CREATE TYPE test_schema.separate AS ENUM ('x', 'y');
CREATE TYPE test_schema.mood AS ENUM ('a', 'b');
CREATE TABLE test_schema.moods (
  x integer,
  h test_schema.mood,
  g test_schema.mood,
  CHECK (g = h)
);
CREATE VIEW test_schema.moods_v AS SELECT g::text AS g FROM test_schema.moods;
CREATE FUNCTION test_schema.moods_f() RETURNS text LANGUAGE sql
  BEGIN ATOMIC SELECT g::text FROM test_schema.moods LIMIT 1; END;
CREATE TABLE test_schema.pinned (
  a integer,
  g integer
);
CREATE TABLE test_schema.to_mood (
  x integer,
  g test_schema.mood DEFAULT 'a'::test_schema.mood
);

CREATE TYPE test_schema.label AS ENUM ('one');
CREATE TABLE test_schema.new_default (
  id integer,
  g test_schema.label DEFAULT 'one'::test_schema.label
);

CREATE COLLATION test_schema.co (provider = libc, locale = 'POSIX');
CREATE TABLE test_schema.collated (
  a text,
  g text COLLATE test_schema.co
);

CREATE TYPE test_schema.flag AS ENUM ('x', 'y');
CREATE TYPE test_schema.result AS ENUM ('one', 'two');
CREATE TABLE test_schema.to_enum (
  a test_schema.flag,
  g test_schema.result
);

CREATE TABLE test_schema.e_parent1 (
  a integer,
  g integer
);
CREATE TABLE test_schema.e_parent2 (
  a integer,
  g integer
);
CREATE TABLE test_schema.e_child () INHERITS (
  test_schema.e_parent1, test_schema.e_parent2
);
CREATE TABLE test_schema.e_mid1 () INHERITS (test_schema.e_parent1);
CREATE TABLE test_schema.e_mid2 () INHERITS (test_schema.e_parent2);
CREATE TABLE test_schema.e_grandchild (x integer, y integer) INHERITS (
  test_schema.e_mid1, test_schema.e_mid2
);

CREATE TABLE test_schema.parts (
  a integer,
  g integer
) PARTITION BY RANGE (a);
CREATE TABLE test_schema.parts_1 PARTITION OF test_schema.parts
  FOR VALUES FROM (0) TO (100);

CREATE TABLE test_schema.gp_root (keep integer);
CREATE TABLE test_schema.gp_mid () INHERITS (test_schema.gp_root);
CREATE TABLE test_schema.gp_leaf (g integer) INHERITS (test_schema.gp_mid);
