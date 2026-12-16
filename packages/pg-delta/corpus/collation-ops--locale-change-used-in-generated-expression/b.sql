-- The collation is re-created while a generated expression (not a column's
-- declared collation) uses it.
CREATE COLLATION co (locale = 'POSIX');
CREATE TABLE t (id int, raw text, g text GENERATED ALWAYS AS (lower(raw COLLATE co)) STORED);
