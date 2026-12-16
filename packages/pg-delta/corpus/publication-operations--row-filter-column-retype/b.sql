-- PostgreSQL refuses to retype a column a publication WHERE clause reads. The
-- filter's text is the same in both states, so only the retype can rebuild it.
CREATE TABLE t (id int PRIMARY KEY, a bigint);
CREATE PUBLICATION p FOR TABLE t WHERE (a IS NOT NULL) WITH (publish = 'insert');
