-- Changing a STORED generated column's collation rewrites the table.
CREATE TABLE t (id int, a text, g text COLLATE "POSIX" GENERATED ALWAYS AS (a || '!') STORED);
