-- The table's owner role is dropped after ownership moves to another role; the
-- table and its rows stay.
CREATE ROLE corpus_new_owner NOLOGIN;
CREATE TABLE t (id int);
ALTER TABLE t OWNER TO corpus_new_owner;
