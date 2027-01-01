CREATE SCHEMA test_schema;

CREATE DOMAIN test_schema.age AS integer;

CREATE TABLE test_schema.people (age test_schema.age);

-- a SQL-standard body over the row type blocks validating the domain
CREATE FUNCTION test_schema.next_age(p test_schema.people) RETURNS integer
  LANGUAGE sql IMMUTABLE RETURN p.age + 1;
COMMENT ON FUNCTION test_schema.next_age IS 'age in a year';
REVOKE EXECUTE ON FUNCTION test_schema.next_age FROM PUBLIC;
CREATE VIEW test_schema.next_ages AS
  SELECT test_schema.next_age(people) AS next_age FROM test_schema.people;

-- a quoted body does not block it; last_age gets a SQL-standard one in b.sql
CREATE FUNCTION test_schema.last_age(p test_schema.people) RETURNS integer
  LANGUAGE sql IMMUTABLE AS 'SELECT p.age - 1';
CREATE PROCEDURE test_schema.show_age(p test_schema.people)
  LANGUAGE sql AS 'SELECT p.age';
