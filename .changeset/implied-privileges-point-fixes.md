---
"@supabase/pg-delta": patch
---

Fix four plans that left the wrong privileges because they predicted what PostgreSQL grants implicitly from the wrong role:

- A grant to an object's previous owner is issued again after `ALTER … OWNER TO`, which moves the previous owner's ACL entries to the new owner (#627). Grants for the previous and the new owner on that object are ordered after the owner change.
- Default-privilege cleanup on a created object follows the role that runs `CREATE` (the applier), not the object's desired owner, so a table created for another owner, or one whose owner the Supabase profile leaves implicit, no longer keeps the applier's default grants (#628, #629).
- Default privileges are read relative to what their row starts from: a per-schema entry only adds to the global default, so a schema-level grant to the role itself or to PUBLIC is kept as a grant instead of being read as "PUBLIC lost EXECUTE", and a global revoke of some of the role's own privileges is planned as that `REVOKE` instead of a no-op `GRANT` (#630).
