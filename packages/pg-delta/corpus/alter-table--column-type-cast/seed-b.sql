-- seed data: orders.amount is already integer; priced uses its numeric(12,4) default
INSERT INTO test_schema.orders (id, amount) VALUES (1, 42), (2, 100);
INSERT INTO test_schema.priced (id) VALUES (1);
INSERT INTO test_schema.measured VALUES (1, 13, '2026-01-05 10:00:01', 0.5);
