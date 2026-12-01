-- PostgreSQL refuses to alter the type or collation of a column a
-- generated column reads.
CREATE TABLE t (id int, c text COLLATE "POSIX", g text GENERATED ALWAYS AS (c || '!') STORED);
