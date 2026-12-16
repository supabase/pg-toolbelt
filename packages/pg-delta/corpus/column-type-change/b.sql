CREATE SCHEMA app;
CREATE TABLE app.events (id integer PRIMARY KEY, payload_size bigint NOT NULL);
-- kb and mb read bytes: PostgreSQL rejects the retype under a generated column,
-- so both are dropped before ALTER COLUMN TYPE and re-added after, mb with its
-- own new type (CLI-3473)
CREATE TABLE app.uploads (id integer PRIMARY KEY, bytes bigint NOT NULL, kb bigint GENERATED ALWAYS AS (bytes / 1024) STORED, mb bigint GENERATED ALWAYS AS (bytes / 1048576) STORED);
