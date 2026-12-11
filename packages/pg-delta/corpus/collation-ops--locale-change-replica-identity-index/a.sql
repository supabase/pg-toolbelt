CREATE COLLATION co (locale = 'C');
CREATE TABLE t (id int, name text COLLATE co NOT NULL);
CREATE UNIQUE INDEX t_name_key ON t (name);
ALTER TABLE t REPLICA IDENTITY USING INDEX t_name_key;
