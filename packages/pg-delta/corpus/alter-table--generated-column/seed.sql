-- (2, 2) is a fixed point of both generation expressions (2 + 2 = 2 * 2 = 4), so
-- the stored `computed` value is identical before and after the expression change
-- and the data-proof fingerprint holds — while value_a / value_b (the real user
-- data) gain fingerprint protection. If you change either expression, pick a new
-- fixed point. OMIT `computed`: GENERATED ALWAYS rejects explicit inserts.
INSERT INTO test_schema.calculations (id, value_a, value_b) VALUES (1, 2, 2);
INSERT INTO test_schema.users (id, first_name, last_name) VALUES (1, 'Jane', 'Doe');
INSERT INTO test_schema.drops (a) VALUES (10);
INSERT INTO test_schema.retypes (a) VALUES (10);
INSERT INTO test_schema.moods (x, h) VALUES (1, 'a');
INSERT INTO test_schema.to_mood (x) VALUES (1);
INSERT INTO test_schema.new_default (id) VALUES (1);
INSERT INTO test_schema.to_enum (a) VALUES ('x');
INSERT INTO test_schema.e_parent1 (a) VALUES (10);
INSERT INTO test_schema.e_parent2 (a) VALUES (10);
INSERT INTO test_schema.e_mid1 (a) VALUES (20);
INSERT INTO test_schema.e_mid2 (a) VALUES (20);
INSERT INTO test_schema.parts (a) VALUES (10);
-- a NULL input keeps g NULL, so the PG14 re-add matches
INSERT INTO test_schema.pinned (a) VALUES (NULL);
INSERT INTO test_schema.gp_leaf (keep, a) VALUES (1, 1);
