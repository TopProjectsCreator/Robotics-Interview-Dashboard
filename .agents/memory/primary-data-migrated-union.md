---
name: Primary Supabase data merged into Railway Postgres (union of both projects)
description: 2026-11-27 the primary DB came back; dumped and merged with secondary data into live railway DB — 6,980 messages total.
---

When Supabase restored the primary DB listener (REST/Storage still 402), `pg_dump -Fc` via the pooler succeeded and was restored into a separate `primary_recovery` database on Railway Postgres. The live `railway` DB (secondary copy) was NOT a subset: it had 837 messages and 140 storage objects absent from primary, while primary had 1,363 messages and 9 accounts absent from secondary.

**Why:** replacing one with the other would have lost data. Used `dblink` (available on Railway Postgres) to merge both directions with `INSERT ... ON conflict do nothing` — fast server-side, unlike row-by-row inserts over the TCP proxy (1 row/90s). Final live counts: 6,980 messages, 3,296 reads, 29 accounts, 14 CAD models, 141 storage objects. `secondary_backup` and `primary_recovery` databases preserved as snapshots.

**How to apply:** before any DB cutover, compare row IDs across both sources — "primary" is not automatically a superset. `pg_terminate_backend` to make a template-copy snapshot killed prod's pooled connections and emitted an unhandled pool error (Railway restarted it); prefer `pg_dump` for snapshots instead. Storage bytes remain 402-gated on both Supabase projects; the object-path links in chat messages are intact, so images will render once Storage access returns.
