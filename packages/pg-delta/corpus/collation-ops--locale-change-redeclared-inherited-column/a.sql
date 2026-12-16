CREATE COLLATION co (locale = 'C');
CREATE TABLE parent (id int, c text COLLATE co);
CREATE TABLE child (c text COLLATE co) INHERITS (parent);
