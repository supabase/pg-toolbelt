CREATE COLLATION co (locale = 'C');
CREATE TABLE t (id int, raw text, g text GENERATED ALWAYS AS (lower(raw COLLATE co)) STORED);
