---
"@supabase/pg-delta": patch
---

Fix plans that failed at apply when an object that something else depends on is re-created or retyped. A column now moves off a collation the plan re-creates and back onto it, a STORED generated column is re-added around a function it calls that must be re-created, a foreign key is dropped and re-added when both of its ends are retyped, a policy on a column of an enum that loses a label is re-created around the column's retype, and an enum that loses a label keeps its grants, comment and owner. A surviving object the plan cannot carry across such a change is now refused at plan time with an error naming both objects, instead of failing the `DROP` at apply. Plans now carry a new action change kind, `{ kind: "dependency", on }`, for the collation move.
