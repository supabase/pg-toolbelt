-- The table is replaced (new partition strategy) while the collation one of
-- its columns declares is re-created.
CREATE COLLATION co (locale = 'POSIX');
CREATE TABLE t (id int NOT NULL, c text COLLATE co) PARTITION BY LIST (id);
CREATE TABLE t_1 PARTITION OF t FOR VALUES IN (1);
