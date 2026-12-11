CREATE ROLE corpus_old_owner NOLOGIN;
CREATE TABLE t (id int);
ALTER TABLE t OWNER TO corpus_old_owner;
