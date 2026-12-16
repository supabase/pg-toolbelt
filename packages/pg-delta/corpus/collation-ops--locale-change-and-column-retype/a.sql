CREATE COLLATION co (locale = 'C');
CREATE TABLE t (id int, c varchar(50) COLLATE co);
