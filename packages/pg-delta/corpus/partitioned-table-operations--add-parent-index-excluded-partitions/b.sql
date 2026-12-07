-- Runtime-managed daily partitions (e.g. created by a cron job) are excluded
-- from the managed view by the scenario policy (`partitionOf`). Only the
-- partitioned parent is declared.
CREATE SCHEMA app;
CREATE TABLE app.events (
  id bigint NOT NULL,
  tenant_id uuid NOT NULL,
  created_at timestamptz NOT NULL
) PARTITION BY RANGE (created_at);
CREATE TABLE app.events_20260101 PARTITION OF app.events
  FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-01-02 00:00:00+00');
CREATE TABLE app.events_20260102 PARTITION OF app.events
  FOR VALUES FROM ('2026-01-02 00:00:00+00') TO ('2026-01-03 00:00:00+00');
-- The declared change: a new index on the parent. In PostgreSQL this cascades
-- to every partition, so the parent index is valid.
CREATE INDEX events_tenant_id_idx ON app.events (tenant_id);
