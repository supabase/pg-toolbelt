-- The collation is re-created while only the partition key (not the column)
-- uses it. The partition's rows must survive.
CREATE COLLATION co (locale = 'POSIX');
CREATE TABLE t (k text NOT NULL, v int) PARTITION BY RANGE ((k COLLATE co));
CREATE TABLE t_a PARTITION OF t FOR VALUES FROM ('a') TO ('m');
