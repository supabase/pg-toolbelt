-- seed data: orders.amount contains numeric strings castable to integer
INSERT INTO test_schema.orders (id, amount) VALUES (1, '42'), (2, '100');
INSERT INTO test_schema.priced (id) VALUES (1);
INSERT INTO test_schema.measured VALUES (1, 12.75, '2026-01-05 10:00:00.987654', 0.123456789012345);
