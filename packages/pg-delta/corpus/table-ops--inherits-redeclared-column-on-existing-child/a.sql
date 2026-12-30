-- An existing child starts (or stops) redeclaring an inherited column. Neither
-- ADD COLUMN nor DROP COLUMN on the child can express it.
CREATE SCHEMA s;

CREATE TABLE s.a_parent (id int, x int);
CREATE TABLE s.z_child (note text) INHERITS (s.a_parent);

-- g becomes plain while g_child starts and h_child stops redeclaring it, so
-- each parent's g is replaced: after a parent DROP EXPRESSION, g_child's ADD
-- COLUMN fails with "already exists" and h_child's DROP COLUMN with "cannot
-- drop inherited column". The scenario stays pinned on x (expected-red.ts), so
-- it only proves g and h do not fail before x does.
CREATE TABLE s.g_parent (a int, g int GENERATED ALWAYS AS (a + 1) STORED);
CREATE TABLE s.g_child () INHERITS (s.g_parent);
CREATE TABLE s.h_parent (a int, g int GENERATED ALWAYS AS (a + 1) STORED);
CREATE TABLE s.h_child (g int) INHERITS (s.h_parent);
