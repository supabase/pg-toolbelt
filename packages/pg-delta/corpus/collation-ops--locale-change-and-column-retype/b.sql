-- The column is retyped while the collation it declares is re-created.
CREATE COLLATION co (locale = 'POSIX');
CREATE TABLE t (id int, c text COLLATE co);
