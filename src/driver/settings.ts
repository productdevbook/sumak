import { InvalidArgumentError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quote, echo } from "../utils/quote.ts"

/**
 * Values the database keeps for one transaction, by name: what a row-level security policy reads.
 *
 * ```ts
 * import type { TransactionSettings } from "sumak"
 *
 * const settings: TransactionSettings = { "app.tenant_id": 7, "app.admin": false }
 * await db.transaction((trx) => trx.selectFrom("users").select("id").many(), { settings })
 * ```
 */
export type TransactionSettings = Readonly<Record<string, string | number | boolean | bigint>>

export interface SettingStatement {
  readonly sql: string
  readonly params: readonly unknown[]
}

const NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/

export function assertSettingValues(settings: TransactionSettings): void {
  for (const [name, value] of Object.entries(settings)) {
    if (!NAME.test(name)) {
      throw new InvalidArgumentError(
        `a setting name is two lower-case words with a dot, such as "app.tenant_id", got ${echo(name)}.`,
      )
    }
    const known = ["string", "boolean", "bigint"].includes(typeof value) || Number.isFinite(value)
    if (!known) {
      throw new InvalidArgumentError(
        `the setting ${quote(name)} must be a string, a finite number, a boolean or a bigint.`,
      )
    }
  }
}

function statementFor(dialect: SQLDialect, name: string, value: string): SettingStatement[] {
  switch (dialect) {
    case "pg":
      return [{ sql: "SELECT set_config($1, $2, true)", params: [name, value] }]
    case "mysql":
      return [{ sql: `SET @${name} = ?`, params: [value] }]
    case "mssql":
      return [
        { sql: "EXEC sp_set_session_context @key = @p0, @value = @p1", params: [name, value] },
      ]
    case "sqlite":
      return []
  }
}

/** Runs inside the transaction, before its first statement. */
export function setStatements(
  dialect: SQLDialect,
  settings: TransactionSettings = {},
): SettingStatement[] {
  assertSettingValues(settings)
  return Object.entries(settings).flatMap(([name, value]) =>
    statementFor(dialect, name, String(value)),
  )
}

/**
 * Runs after COMMIT or ROLLBACK on the same connection, where the values outlive the transaction;
 * PostgreSQL forgets them by itself.
 */
export function unsetStatements(
  dialect: SQLDialect,
  settings: TransactionSettings = {},
): SettingStatement[] {
  return Object.keys(settings).flatMap((name): SettingStatement[] => {
    if (dialect === "mysql") return [{ sql: `SET @${name} = NULL`, params: [] }]
    if (dialect !== "mssql") return []
    return [{ sql: "EXEC sp_set_session_context @key = @p0, @value = NULL", params: [name] }]
  })
}

/** Whether `sql` is one of {@link unsetStatements}. */
export function unsetsSetting(sql: string): boolean {
  return /^SET @[a-z0-9_.]+ = NULL$|^EXEC sp_set_session_context @key = @p0, @value = NULL$/.test(
    sql,
  )
}
