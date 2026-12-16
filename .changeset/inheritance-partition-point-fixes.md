---
"@supabase/pg-delta": patch
---

Fix several plans for inheritance and partitioned tables. The proof counts and fingerprints only a plain table's own rows, so dropping an inheritance child no longer reads as rows lost on its parent (#633). A removed column-level grant on a replaced table folds into the table's `DROP` instead of cycling (#624). A replaced table's foreign keys are dropped by their own `ALTER TABLE … DROP CONSTRAINT`, as on a plain removal (#632). A partition is detached before it is dropped when a foreign key references its partitioned table (#626). A parent's `DROP NOT NULL` uses `ONLY` when an inheritance child keeps its own `NOT NULL` (#623). Publication membership of a table with inheritance children is added and dropped with `TABLE ONLY` (#625). A child column that is both declared and inherited is declared in the child's `CREATE TABLE … INHERITS`, and its type change is left to the parent's recursive `ALTER` (#622).
