CREATE TABLE t (id int, c text COLLATE "C", g text GENERATED ALWAYS AS (c || '!') STORED);
