-- A typed table follows its composite type; its rows must survive.
CREATE TYPE ct AS (a int, b text);
CREATE TABLE t OF ct;
