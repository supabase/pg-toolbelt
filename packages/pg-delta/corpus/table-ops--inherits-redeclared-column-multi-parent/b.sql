CREATE SCHEMA s;

CREATE TABLE s.a_parent1 (id int, x int DEFAULT 1);
CREATE TABLE s.a_parent2 (x int DEFAULT 2);

CREATE TABLE s.g_parent1 (a int, g int);
CREATE TABLE s.g_parent2 (a int, g int);
CREATE TABLE s.g_child () INHERITS (s.g_parent1, s.g_parent2);
