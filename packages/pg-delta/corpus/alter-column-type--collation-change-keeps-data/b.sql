-- A collation-only change keeps the column's values.
CREATE TABLE t (id int, c text COLLATE "POSIX");
