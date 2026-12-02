---
"@supabase/pg-delta": patch
---

`prove` now checks the content of a table of plain built-in column types where the plan only widened or added columns, by casting the rows back to their old shape, instead of trusting its row count alone. A value such a change would hide now fails the proof.
