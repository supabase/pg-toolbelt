CREATE TABLE t (id int PRIMARY KEY, a integer);
CREATE PUBLICATION p FOR TABLE t WHERE (a IS NOT NULL) WITH (publish = 'insert');
