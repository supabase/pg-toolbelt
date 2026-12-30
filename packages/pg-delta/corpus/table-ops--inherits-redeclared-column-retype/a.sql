-- Parent and a child that redeclares the inherited column both change its type.
-- Only the parent's ALTER COLUMN TYPE is valid; it reaches the child.
CREATE SCHEMA s;

CREATE TABLE s.a_parent (id int, x int);
CREATE TABLE s.z_child (x int, note text) INHERITS (s.a_parent);

-- g becomes plain and bigint while g_child redeclares it. Both g columns are
-- replaced: under a parent DROP EXPRESSION the child's retype would run on a
-- column that is still generated. The scenario stays pinned on x
-- (expected-red.ts), so it only proves g does not fail before x does.
CREATE TABLE s.g_parent (a int, g int GENERATED ALWAYS AS (a + 1) STORED);
CREATE TABLE s.g_child (g int) INHERITS (s.g_parent);
