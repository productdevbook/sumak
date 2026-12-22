/** A schema with an enum, a type sumak has no column for, an identity, a view and a check. */
export const SCHEMA_SQL = `CREATE TYPE mood AS ENUM ('calm', 'loud');
CREATE TABLE users (
  id serial PRIMARY KEY,
  full_name text NOT NULL,
  mood mood,
  balance numeric(10, 2) NOT NULL DEFAULT 0,
  joined timestamp NOT NULL DEFAULT '2026-01-02 03:04:05',
  location point,
  CONSTRAINT named CHECK (full_name <> '')
);
CREATE TABLE orders (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  total integer NOT NULL
);
CREATE INDEX orders_by_user ON orders (user_id);
CREATE VIEW names AS SELECT id, full_name FROM users;
`
