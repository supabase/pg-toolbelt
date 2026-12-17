-- Removing a label rebuilds the enum, which must keep PUBLIC's USAGE revoked.
-- Another enum gains a value that a column default uses in the same plan. The
-- new value cannot be used before it is committed, so the plan has two
-- segments, with the rebuild in the first.
CREATE TYPE mood AS ENUM ('sad');
REVOKE USAGE ON TYPE mood FROM PUBLIC;
CREATE TYPE status AS ENUM ('a', 'x');
CREATE TABLE u (s status DEFAULT 'x');
