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
