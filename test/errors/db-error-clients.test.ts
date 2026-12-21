import { describe, expect, it } from "vitest"

import type { DbError } from "../../src/errors.ts"
import type { SQLDialect } from "../../src/types.ts"
import { clientError, dbErrorOf } from "../helpers/errors.ts"

type Said = Partial<Pick<DbError, "kind" | "nativeCode" | "constraint" | "table" | "columns">>

// The fields each client sets, as its own error class does.
const cases: [string, SQLDialect, Error, Said][] = [
  [
    "pg",
    "pg",
    clientError('duplicate key value violates unique constraint "posts_slug_key"', {
      severity: "ERROR",
      code: "23505",
      detail: 'Key (tenant_id, "postSlug")=(1, a) already exists.',
      schema: "public",
      table: "posts",
      constraint: "posts_slug_key",
      column: undefined,
    }),
    {
      kind: "unique",
      nativeCode: "23505",
      constraint: "posts_slug_key",
      table: "posts",
      columns: ["tenant_id", "postSlug"],
    },
  ],
  [
    "pg, not null",
    "pg",
    clientError('null value in column "name" of relation "users" violates not-null constraint', {
      code: "23502",
      detail: "Failing row contains (1, null).",
      table: "users",
      column: "name",
    }),
    { kind: "notNull", table: "users", columns: ["name"], constraint: undefined },
  ],
  [
    "pg, an expression index",
    "pg",
    clientError("duplicate key", {
      code: "23505",
      detail: "Key (lower(email))=(a) already exists.",
      table: "users",
      constraint: "users_lower_idx",
    }),
    { kind: "unique", constraint: "users_lower_idx", columns: undefined },
  ],
  [
    "pg, a lost connection",
    "pg",
    clientError("Connection terminated unexpectedly"),
    { kind: "connection", nativeCode: undefined },
  ],
  [
    "postgres.js",
    "pg",
    clientError('insert or update on table "posts" violates foreign key constraint', {
      name: "PostgresError",
      severity: "ERROR",
      code: "23503",
      detail: 'Key (author_id)=(9) is not present in table "users".',
      schema_name: "public",
      table_name: "posts",
      constraint_name: "posts_author_fk",
    }),
    {
      kind: "foreignKey",
      nativeCode: "23503",
      constraint: "posts_author_fk",
      table: "posts",
      columns: ["author_id"],
    },
  ],
  [
    "Bun.SQL",
    "pg",
    clientError("duplicate key value violates unique constraint", {
      name: "PostgresError",
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "23505",
      detail: "Key (email)=(a) already exists.",
      table: "users",
      constraint: "users_email_key",
    }),
    {
      kind: "unique",
      nativeCode: "23505",
      constraint: "users_email_key",
      table: "users",
      columns: ["email"],
    },
  ],
  [
    "mysql2, unique on MySQL",
    "mysql",
    clientError("Duplicate entry 'it's for key 'x'' for key 'users.users_email_key'", {
      code: "ER_DUP_ENTRY",
      errno: 1062,
      sqlState: "23000",
    }),
    { kind: "unique", nativeCode: 1062, constraint: "users_email_key", table: "users" },
  ],
  [
    "mysql2, unique on MariaDB",
    "mysql",
    clientError("Duplicate entry 'a' for key 'users_email_key'", {
      code: "ER_DUP_ENTRY",
      errno: 1062,
    }),
    { kind: "unique", constraint: "users_email_key", table: undefined },
  ],
  [
    "mysql2, foreign key",
    "mysql",
    clientError(
      "Cannot add or update a child row: a foreign key constraint fails (`shop`.`posts`, CONSTRAINT `posts_author_fk` FOREIGN KEY (`author_id`, `org_id`) REFERENCES `users` (`id`, `org_id`))",
      { code: "ER_NO_REFERENCED_ROW_2", errno: 1452 },
    ),
    {
      kind: "foreignKey",
      constraint: "posts_author_fk",
      table: "posts",
      columns: ["author_id", "org_id"],
    },
  ],
  [
    "mysql2, not null",
    "mysql",
    clientError("Column 'name' cannot be null", { code: "ER_BAD_NULL_ERROR", errno: 1048 }),
    { kind: "notNull", columns: ["name"], table: undefined },
  ],
  [
    "mysql2, no default",
    "mysql",
    clientError("Field 'name' doesn't have a default value", {
      code: "ER_NO_DEFAULT_FOR_FIELD",
      errno: 1364,
    }),
    { kind: "notNull", columns: ["name"] },
  ],
  [
    "mysql2, check on MySQL",
    "mysql",
    clientError("Check constraint 'users_age_check' is violated.", {
      code: "ER_CHECK_CONSTRAINT_VIOLATED",
      errno: 3819,
    }),
    { kind: "check", constraint: "users_age_check", table: undefined },
  ],
  [
    "mysql2, check on MariaDB",
    "mysql",
    clientError("CONSTRAINT `users_age_check` failed for `shop`.`users`", { errno: 4025 }),
    { kind: "check", constraint: "users_age_check", table: "users" },
  ],
  [
    "mssql, unique key",
    "mssql",
    clientError(
      "Violation of UNIQUE KEY constraint 'users_email_key'. Cannot insert duplicate key in object 'dbo.users'. The duplicate key value is (a).",
      { name: "RequestError", code: "EREQUEST", number: 2627 },
    ),
    { kind: "unique", nativeCode: 2627, constraint: "users_email_key", table: "users" },
  ],
  [
    "mssql, unique index",
    "mssql",
    clientError(
      "Cannot insert duplicate key row in object 'dbo.users' with unique index 'users_email_idx'. The duplicate key value is (a).",
      { code: "EREQUEST", number: 2601 },
    ),
    { kind: "unique", constraint: "users_email_idx", table: "users" },
  ],
  [
    "mssql, not null",
    "mssql",
    clientError(
      "Cannot insert the value NULL into column 'name', table 'shop.dbo.users'; column does not allow nulls. INSERT fails.",
      { code: "EREQUEST", number: 515 },
    ),
    { kind: "notNull", table: "users", columns: ["name"] },
  ],
  [
    "mssql, check",
    "mssql",
    clientError(
      'The INSERT statement conflicted with the CHECK constraint "users_age_check". The conflict occurred in database "shop", table "dbo.users", column \'age\'.',
      { code: "EREQUEST", number: 547 },
    ),
    { kind: "check", constraint: "users_age_check", table: "users", columns: ["age"] },
  ],
  [
    "mssql, foreign key: the table in the text is the referenced one",
    "mssql",
    clientError(
      'The INSERT statement conflicted with the FOREIGN KEY constraint "posts_author_fk". The conflict occurred in database "shop", table "dbo.users", column \'id\'.',
      { code: "EREQUEST", number: 547 },
    ),
    { kind: "foreignKey", constraint: "posts_author_fk", table: undefined, columns: undefined },
  ],
  [
    "mssql, a referenced row",
    "mssql",
    clientError(
      'The DELETE statement conflicted with the REFERENCE constraint "posts_author_fk". The conflict occurred in database "shop", table "dbo.posts", column \'author_id\'.',
      { code: "EREQUEST", number: 547 },
    ),
    {
      kind: "foreignKey",
      constraint: "posts_author_fk",
      table: "posts",
      columns: ["author_id"],
    },
  ],
  [
    "better-sqlite3",
    "sqlite",
    clientError("UNIQUE constraint failed: users.org_id, users.email", {
      name: "SqliteError",
      code: "SQLITE_CONSTRAINT_UNIQUE",
    }),
    {
      kind: "unique",
      nativeCode: "SQLITE_CONSTRAINT_UNIQUE",
      table: "users",
      columns: ["org_id", "email"],
    },
  ],
  [
    "better-sqlite3, an expression index",
    "sqlite",
    clientError("UNIQUE constraint failed: index 'users_lower_idx'", {
      code: "SQLITE_CONSTRAINT_UNIQUE",
    }),
    { kind: "unique", constraint: "users_lower_idx", table: undefined },
  ],
  [
    "better-sqlite3, an unnamed check",
    "sqlite",
    clientError("CHECK constraint failed: age > 0", { code: "SQLITE_CONSTRAINT_CHECK" }),
    { kind: "check", constraint: undefined },
  ],
  [
    "node:sqlite",
    "sqlite",
    clientError("NOT NULL constraint failed: users.name", {
      code: "ERR_SQLITE_ERROR",
      errcode: 1299,
      errstr: "constraint failed",
    }),
    {
      kind: "notNull",
      nativeCode: "SQLITE_CONSTRAINT_NOTNULL",
      table: "users",
      columns: ["name"],
    },
  ],
  [
    "libSQL",
    "sqlite",
    clientError("SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: users.email", {
      name: "LibsqlError",
      code: "SQLITE_CONSTRAINT",
      extendedCode: "SQLITE_CONSTRAINT_UNIQUE",
    }),
    {
      kind: "unique",
      nativeCode: "SQLITE_CONSTRAINT_UNIQUE",
      table: "users",
      columns: ["email"],
    },
  ],
  [
    "libSQL without the extended code",
    "sqlite",
    clientError("SQLITE_CONSTRAINT: SQLite error: FOREIGN KEY constraint failed", {
      code: "SQLITE_CONSTRAINT",
    }),
    { kind: "foreignKey", nativeCode: "SQLITE_CONSTRAINT" },
  ],
  [
    "D1",
    "sqlite",
    clientError(
      "D1_ERROR: UNIQUE constraint failed: users.email: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)",
    ),
    {
      kind: "unique",
      nativeCode: "SQLITE_CONSTRAINT_UNIQUE",
      table: "users",
      columns: ["email"],
    },
  ],
  [
    "D1, a named check",
    "sqlite",
    clientError("D1_ERROR: CHECK constraint failed: users_age_check: SQLITE_CONSTRAINT"),
    { kind: "check", nativeCode: "SQLITE_CONSTRAINT", constraint: "users_age_check" },
  ],
]

describe("the error of each client", () => {
  it.each(cases)("%s", async (_client, dialect, cause, said) => {
    const error = await dbErrorOf(dialect, cause)
    for (const [key, value] of Object.entries(said)) {
      expect(error[key as keyof Said], key).toEqual(value)
    }
    expect(error.cause).toBe(cause)
  })
})
