-- Two parents give x conflicting defaults; CREATE TABLE ... INHERITS succeeds
-- only when the child declares its own default in the same statement.
CREATE SCHEMA s;

CREATE TABLE s.a_parent1 (id int, x int DEFAULT 1);
CREATE TABLE s.a_parent2 (x int DEFAULT 2);
CREATE TABLE s.z_child (x int DEFAULT 3) INHERITS (s.a_parent1, s.a_parent2);

-- Both parents' stored generated g become plain, and each parent's DROP
-- EXPRESSION recurses into the child inheriting it from both.
CREATE TABLE s.g_parent1 (a int, g int GENERATED ALWAYS AS (a + 1) STORED);
CREATE TABLE s.g_parent2 (a int, g int GENERATED ALWAYS AS (a + 1) STORED);
CREATE TABLE s.g_child () INHERITS (s.g_parent1, s.g_parent2);
