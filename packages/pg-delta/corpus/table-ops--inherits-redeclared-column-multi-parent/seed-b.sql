-- g = a + 1, so the reverse re-add of the generated column recomputes 11
INSERT INTO s.g_child (a, g) VALUES (10, 11);
