-- (2, 2) is a fixed point of both generation expressions (2 + 2 = 2 * 2 = 4), so
-- the stored `computed` value is identical before and after the expression change
-- and the data-proof fingerprint holds — while value_a / value_b (the real user
-- data) gain fingerprint protection. If you change either expression, pick a new
-- fixed point. OMIT `computed`: GENERATED ALWAYS rejects explicit inserts.
INSERT INTO test_schema.calculations (id, value_a, value_b) VALUES (1, 2, 2);
INSERT INTO test_schema.users (id, first_name, last_name) VALUES (1, 'Jane', 'Doe');
-- c = a + 1, so the reverse re-add of the generated column recomputes 11
INSERT INTO test_schema.drops (a, c) VALUES (10, 11);
-- the other plain columns hold what the reverse's re-added expression
-- computes; retypes.g, new_default.g, to_mood.g and to_enum.g change type,
-- so the proof checks only their row count
INSERT INTO test_schema.retypes (a, g) VALUES (10, 10);
INSERT INTO test_schema.moods (x, h, g) VALUES (1, 'a', 'a');
INSERT INTO test_schema.to_mood (x, g) VALUES (1, 'a');
INSERT INTO test_schema.new_default (id, g) VALUES (1, 'one');
INSERT INTO test_schema.to_enum (a, g) VALUES ('x', 'one');
INSERT INTO test_schema.e_parent1 (a, g) VALUES (10, 11);
INSERT INTO test_schema.e_parent2 (a, g) VALUES (10, 12);
INSERT INTO test_schema.e_mid1 (a, g) VALUES (20, 21);
INSERT INTO test_schema.e_mid2 (a, g) VALUES (20, 22);
INSERT INTO test_schema.parts (a, g) VALUES (10, 11);
INSERT INTO test_schema.pinned (a, g) VALUES (NULL, NULL);
-- the reverse re-adds a as NULL, so g recomputes NULL
INSERT INTO test_schema.gp_leaf (keep) VALUES (1);
