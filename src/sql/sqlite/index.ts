import { sqliteDialect } from "../../dialect/sqlite.ts"
import { quoteIdentifier } from "../../utils/identifier.ts"
import {
  countSelects,
  hasImplicitGroup,
  hasOuterJoin,
  hasWord,
  isCertain,
  SET_OPERATIONS,
  verbOf,
} from "../certain.ts"
import { EngineSetupError } from "../engine.ts"
import type {
  DeclaredType,
  EngineOptions,
  EngineReport,
  ReportedType,
  SqlDialectModule,
  SqlEngine,
} from "../engine.ts"
import { problemNaming, requireDeclared } from "../locate.ts"
import { itemOfColumn, outlineOf } from "../outline.ts"
import type { Outline } from "../outline.ts"
import { renderSql } from "../parse.ts"
import type { ParsedFile } from "../parse.ts"
import { columnKeyOf } from "../schema-info.ts"
import type { SchemaInfo } from "../schema-info.ts"

interface ResultColumn {
  readonly name: string
  readonly table: string | null
  readonly column: string | null
}

interface Statement {
  all(...params: unknown[]): unknown[]
  columns(): ResultColumn[]
}

type Authorizer = (
  action: number,
  first: string | null,
  second: string | null,
  database: string | null,
  within: string | null,
) => number

/** What this module uses of `node:sqlite`. */
interface Database {
  exec(sql: string): void
  prepare(sql: string): Statement
  setAuthorizer?(callback: Authorizer | null): void
  close(): void
}

interface NodeSqlite {
  readonly DatabaseSync: new (path: string) => Database
}

/** The authorizer actions whose first argument is a table (https://sqlite.org/c3ref/c_alter_table.html). */
const TOUCHES: ReadonlySet<number> = new Set([
  9, // SQLITE_DELETE
  18, // SQLITE_INSERT
  20, // SQLITE_READ
  23, // SQLITE_UPDATE
])
const SQLITE_OK = 0

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function namesIn(message: string): string[] {
  const quoted = [...message.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)
  const after = /: ([\w.$]+)/.exec(message)
  return after === null ? quoted : [...quoted, after[1]!]
}

/**
 * Whether the column SQLite names is behind every row: of a set operation, or of more than one row
 * of VALUES, it names only that of the first part.
 */
function hasOneOrigin(file: ParsedFile): boolean {
  if (hasWord(file, SET_OPERATIONS)) return false
  return !["SELECT", "VALUES"].includes(verbOf(file)) || !hasWord(file, new Set(["VALUES"]))
}

class SqliteEngine implements SqlEngine {
  readonly version: string
  readonly #db: Database
  readonly #schema: SchemaInfo
  /** Every table and view, by its name in small letters. */
  readonly #relations: ReadonlyMap<string, { readonly name: string; readonly view: boolean }>
  readonly #aggregates: ReadonlySet<string>
  readonly #notNull = new Map<string, ReadonlySet<string>>()

  constructor(db: Database, version: string, schema: SchemaInfo) {
    this.#db = db
    this.version = version
    this.#schema = schema
    const relations = this.#rows<{ name: string; type: string }>(
      "SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view')",
    )
    this.#relations = new Map(
      relations.map(({ name, type }) => [name.toLowerCase(), { name, view: type === "view" }]),
    )
    this.#aggregates = new Set(
      this.#rows<{ name: string }>(
        "SELECT DISTINCT name FROM pragma_function_list WHERE type IN ('a', 'w')",
      ).map(({ name }) => name.toLowerCase()),
    )
  }

  async close(): Promise<void> {
    this.#db.close()
  }

  async describe(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<EngineReport> {
    const { sql, order } = renderSql(file, () => "?")
    const { columns, tables, readsView } = this.#prepare(sql, file)
    requireDeclared(file, declared, "SQLite")
    const outline = outlineOf(file)
    const plain = !readsView && this.#readsOneRow(file, outline)
    const traced = hasOneOrigin(file)
    return {
      sql,
      bind: order,
      params: file.params.map(() => ({ name: "", type: undefined, array: false })),
      columns: columns.map(({ name, table, column }, i) => {
        const key =
          !traced || table === null || column === null
            ? undefined
            : columnKeyOf(this.#schema, table, column)
        return {
          name,
          type: { name: "", type: undefined, array: false },
          source: key === undefined ? undefined : { table: table!, column: key },
          notNull:
            isCertain(itemOfColumn(outline, i, columns.length), file) ||
            (plain && table !== null && column !== null && this.#isNotNull(table, column)),
        }
      }),
      tables,
      opaque: false,
    }
  }

  async typeOfColumn(table: string, column: string): Promise<ReportedType> {
    const name = this.#schema.tables[table]![column]!
    const [found] = this.#rows<{ type: string }>(
      "SELECT type FROM pragma_table_xinfo(?) WHERE name = ?",
      table,
      name,
    )
    // INTEGER may be a boolean and TEXT a date, so the declared type settles nothing.
    return { name: found?.type ?? "", type: undefined, array: false }
  }

  #rows<T>(sql: string, ...params: unknown[]): T[] {
    return this.#db.prepare(sql).all(...params) as T[]
  }

  #prepare(
    sql: string,
    file: ParsedFile,
  ): { columns: ResultColumn[]; tables: string[]; readsView: boolean } {
    const touched = new Set<string>()
    let readsView = false
    const touch = (name: string): void => {
      const known = this.#relations.get(name.toLowerCase())
      if (known?.view === true) readsView = true
      touched.add(known?.name ?? name)
    }
    this.#db.setAuthorizer!((action, first, _second, _database, within) => {
      if (TOUCHES.has(action) && first !== null) touch(first)
      // `within` is a trigger or a view.
      if (within !== null && this.#relations.get(within.toLowerCase())?.view === true) touch(within)
      return SQLITE_OK
    })
    try {
      const columns = this.#db.prepare(sql).columns()
      return { columns, tables: [...touched].sort(), readsView }
    } catch (error) {
      const message = messageOf(error)
      throw problemNaming(message, namesIn(message), file)
    } finally {
      this.#db.setAuthorizer!(null)
    }
  }

  /**
   * Whether a result column with a table column behind it holds the value of a row of that table.
   * SQLite names the column also where an outer join, a subquery without rows or an aggregate over
   * no rows puts null in its place.
   */
  #readsOneRow(file: ParsedFile, outline: Outline): boolean {
    if (verbOf(file) !== "SELECT") {
      // VALUES has no items, and SQLite names the column of a subquery in it.
      return (
        outline.items.length > 0 && outline.items.every((item) => countSelects(item.tokens) === 0)
      )
    }
    return (
      countSelects(file.tokens) === 1 &&
      !hasWord(file, SET_OPERATIONS) &&
      !hasWord(file, new Set(["VALUES"])) &&
      !hasOuterJoin(file) &&
      !hasImplicitGroup(file, (name) => this.#aggregates.has(name))
    )
  }

  #isNotNull(table: string, column: string): boolean {
    let columns = this.#notNull.get(table)
    if (columns === undefined) {
      this.#notNull.set(table, (columns = new Set(this.#notNullColumns(table))))
    }
    return columns.has(column)
  }

  #notNullColumns(table: string): string[] {
    const columns = this.#rows<{ name: string; type: string; notnull: number; pk: number }>(
      `PRAGMA table_xinfo(${quoteIdentifier(table, "sqlite")})`,
    )
    const keys = columns.filter((column) => column.pk > 0)
    // Only the alias of the rowid has a primary key without an index. Any other primary key takes null.
    const indexed = this.#rows<{ origin: string }>(
      `PRAGMA index_list(${quoteIdentifier(table, "sqlite")})`,
    ).some(({ origin }) => origin === "pk")
    const [key] = keys
    const rowid = keys.length === 1 && key!.type.toUpperCase() === "INTEGER" && !indexed
    return columns
      .filter((column) => column.notnull === 1 || (rowid && column === key))
      .map((column) => column.name)
  }
}

async function openSqlite({ schema }: EngineOptions): Promise<SqlEngine> {
  let sqlite: NodeSqlite | undefined
  try {
    sqlite = (await import("node:sqlite" as string)) as NodeSqlite
  } catch {
    sqlite = undefined
  }
  const db = sqlite === undefined ? undefined : new sqlite.DatabaseSync(":memory:")
  if (typeof db?.setAuthorizer !== "function") {
    db?.close()
    throw new EngineSetupError(
      "dialect",
      "SQL files for SQLite are checked with node:sqlite: run Node 24.10 or later",
    )
  }
  try {
    for (const statement of schema.ddl) {
      try {
        db.exec(statement)
      } catch (error) {
        throw new EngineSetupError(
          "schema",
          `SQLite refuses the schema: ${messageOf(error)} in ${statement}`,
        )
      }
    }
    const [row] = db.prepare("SELECT sqlite_version() AS version").all() as { version: string }[]
    return new SqliteEngine(db, `SQLite ${row!.version}`, schema)
  } catch (error) {
    db.close()
    throw error
  }
}

export const sqliteSqlFiles: SqlDialectModule = {
  name: "sqlite",
  lex: {
    identifierQuotes: ['"', "`", "["],
    stringQuotes: ["'"],
    backslash: "never",
    dollarQuotes: false,
    hashComments: false,
    nestedComments: false,
    arraySlices: false,
    placeholder: /\?\d*|[@$][A-Za-z_]\w*/y,
  },
  fold: (name) => name,
  dialect: () => sqliteDialect(),
  open: openSqlite,
}
