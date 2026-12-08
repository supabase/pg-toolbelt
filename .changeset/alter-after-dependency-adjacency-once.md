---
"@supabase/pg-delta": patch
---

Speed up planning changes that alter many objects depending on another altered object, such as a schema's owner changing along with its tables: the ordering check now reuses one dependency map instead of rebuilding it for every object. Plans are unchanged.
