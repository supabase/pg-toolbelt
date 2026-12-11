-- Removing a label rebuilds the enum, which must keep PUBLIC's USAGE revoked.
-- Adding a value to another enum in the same plan puts a commit boundary in
-- the plan, so it is not one transaction.
CREATE TYPE mood AS ENUM ('sad');
REVOKE USAGE ON TYPE mood FROM PUBLIC;
CREATE TYPE status AS ENUM ('a', 'x');
