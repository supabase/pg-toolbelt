-- The retype re-applies the unchanged default; SET NOT NULL must not run
-- while the default is dropped.
CREATE TABLE t (id int PRIMARY KEY, c bigint NOT NULL DEFAULT 0);
