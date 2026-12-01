-- The table is replaced (new partition key) while a publication's column
-- list and row filter read its columns.
CREATE TABLE parent (
  id integer NOT NULL DEFAULT 1,
  created_on date NOT NULL DEFAULT '2024-06-01',
  period date NOT NULL DEFAULT '2024-06-01'
) PARTITION BY RANGE (period);
CREATE TABLE p1 PARTITION OF parent FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
CREATE PUBLICATION pub FOR TABLE parent (id, created_on) WHERE (id > 0)
  WITH (publish = 'insert', publish_via_partition_root = true);
