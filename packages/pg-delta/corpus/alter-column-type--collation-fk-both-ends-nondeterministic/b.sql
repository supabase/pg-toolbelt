-- Both ends of the foreign key move to the same nondeterministic collation.
-- PostgreSQL requires the two ends to agree when either collation is
-- nondeterministic, so neither column can change first with the key in place.
CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
CREATE TABLE parent (code text COLLATE ci PRIMARY KEY);
CREATE TABLE child (code text COLLATE ci REFERENCES parent (code));
