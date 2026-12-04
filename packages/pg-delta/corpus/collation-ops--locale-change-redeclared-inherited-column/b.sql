-- The collation is re-created while an inheritance child redeclares the column.
CREATE COLLATION co (locale = 'POSIX');
CREATE TABLE parent (id int, c text COLLATE co);
CREATE TABLE child (c text COLLATE co) INHERITS (parent);
