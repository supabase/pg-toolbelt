-- The collation is re-created under a unique index that is the table's
-- replica identity; the designation must survive the index rebuild.
CREATE COLLATION co (locale = 'POSIX');
CREATE TABLE t (id int, name text COLLATE co NOT NULL);
CREATE UNIQUE INDEX t_name_key ON t (name);
ALTER TABLE t REPLICA IDENTITY USING INDEX t_name_key;
