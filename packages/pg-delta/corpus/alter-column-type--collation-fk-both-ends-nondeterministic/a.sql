CREATE COLLATION ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
CREATE TABLE parent (code text PRIMARY KEY);
CREATE TABLE child (code text REFERENCES parent (code));
