-- The collation is re-created while a partition key column declares it.
-- PostgreSQL refuses ALTER COLUMN ... TYPE on a partition key column, and the
-- partition's rows must survive.
CREATE COLLATION co (locale = 'POSIX');
CREATE TABLE t (k text COLLATE co NOT NULL, v int) PARTITION BY LIST (k);
CREATE TABLE t_a PARTITION OF t FOR VALUES IN ('a');
