CREATE SCHEMA s;

CREATE TABLE s.a_parent (id int, x int);
CREATE TABLE s.z_child (x int, note text) INHERITS (s.a_parent);

CREATE TABLE s.g_parent (a int, g int);
CREATE TABLE s.g_child (g int) INHERITS (s.g_parent);
CREATE TABLE s.h_parent (a int, g int);
CREATE TABLE s.h_child () INHERITS (s.h_parent);
