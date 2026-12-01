-- amount is varchar(10); price is numeric(8,2) with default; measured narrows in b
CREATE SCHEMA test_schema;

CREATE TABLE test_schema.orders (
  id integer NOT NULL,
  amount varchar(10)
);

CREATE TABLE test_schema.priced (
  id integer NOT NULL,
  price numeric(8,2) DEFAULT 0.00
);

CREATE TABLE test_schema.measured (
  id integer NOT NULL,
  amount numeric(10,2),
  at timestamp,
  ratio double precision
);
