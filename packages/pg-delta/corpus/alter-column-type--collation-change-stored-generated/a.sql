CREATE TABLE t (id int, a text, g text COLLATE "C" GENERATED ALWAYS AS (a || '!') STORED);
