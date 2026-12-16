---
"@supabase/pg-delta": patch
---

Speed up planning schemas that create many objects: default-privilege facts are now collected once per plan instead of once for each created object.
