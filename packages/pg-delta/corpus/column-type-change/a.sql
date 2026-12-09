CREATE SCHEMA app;
CREATE TABLE app.events (id integer PRIMARY KEY, payload_size integer NOT NULL);
CREATE TABLE app.uploads (id integer PRIMARY KEY, bytes integer NOT NULL, kb bigint GENERATED ALWAYS AS (bytes / 1024) STORED, mb integer GENERATED ALWAYS AS (bytes / 1048576) STORED);
