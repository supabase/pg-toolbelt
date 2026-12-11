-- PostgreSQL refuses to alter the type or collation of a column a
-- publication WHERE clause reads; the filter text itself does not change.
CREATE TABLE t (id int PRIMARY KEY, c text COLLATE "POSIX");
CREATE PUBLICATION p FOR TABLE t WHERE (c IS NOT NULL) WITH (publish = 'insert');
