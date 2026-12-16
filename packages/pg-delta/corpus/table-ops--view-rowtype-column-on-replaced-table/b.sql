-- The view's definition changes while a column of a table that is itself
-- replaced (new partition key) uses the view's row type.
CREATE VIEW item AS SELECT 2 AS id;
CREATE TABLE snap (seen date NOT NULL, received date NOT NULL, saved item)
  PARTITION BY RANGE (received);
CREATE TABLE snap_2024 PARTITION OF snap FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');
