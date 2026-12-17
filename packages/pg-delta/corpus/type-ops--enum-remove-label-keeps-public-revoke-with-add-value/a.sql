CREATE TYPE mood AS ENUM ('sad', 'happy');
REVOKE USAGE ON TYPE mood FROM PUBLIC;
CREATE TYPE status AS ENUM ('a');
CREATE TABLE u (s status);
