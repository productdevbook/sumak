import { mysqlDialect } from "../../dialect/mysql.ts"
import { quoteIdentifier } from "../../utils/identifier.ts"
import {
  countSelects,
  GROUPING,
  hasImplicitGroup,
  hasOuterJoin,
  hasWord,
  isCertain,
  SET_OPERATIONS,
  verbOf,
} from "../certain.ts"
import { describeDatabase, EngineSetupError, READY } from "../engine.ts"
import type {
  DeclaredType,
  EngineOptions,
  EngineReport,
  MysqlFlavor,
  ReportedColumn,
  ReportedType,
  SqlDialectModule,
  SqlEngine,
  StatementText,
} from "../engine.ts"
import { problemNaming, requireDeclared } from "../locate.ts"
import { itemOfColumn, outlineOf } from "../outline.ts"
import { renderSql } from "../parse.ts"
import type { ParsedFile } from "../parse.ts"
import { columnKeyOf } from "../schema-info.ts"
import type { SchemaInfo } from "../schema-info.ts"
import type { Token } from "../tokenize.ts"
import { returnedAsSelect } from "./returning.ts"
import { NOT_NULL_FLAG, reportedType, SAMPLE, sameType } from "./types.ts"
import type { FieldInfo } from "./types.ts"

type Row = Readonly<Record<string, unknown>>

interface PreparedStatement {
  readonly columns: readonly FieldInfo[]
  close(): unknown
}

/** What this module uses of a `mysql2` connection. */
interface Connection {
  query(sql: string, done: (error: unknown, rows: Row[]) => void): unknown
  prepare(sql: string, done: (error: unknown, statement: PreparedStatement) => void): unknown
  on(event: "error", listener: () => void): unknown
  end(done: () => void): unknown
  destroy(): void
}

interface Mysql2 {
  createConnection(options: { uri: string; multipleStatements: false }): Connection
}

const NAMES: Readonly<Record<MysqlFlavor, string>> = { mysql: "MySQL", mariadb: "MariaDB" }

/** A plain column beside one of these, without GROUP BY, is null over no rows. */
const AGGREGATES: ReadonlySet<string> = new Set(
  (
    "any_value avg bit_and bit_or bit_xor count group_concat json_arrayagg json_objectagg " +
    "max min std stddev stddev_pop stddev_samp st_collect sum var_pop var_samp variance"
  ).split(" "),
)

/** Modes in which the server reads the letters of a statement in another way. */
const OTHER_LETTERS: ReadonlySet<string> = new Set(["ANSI_QUOTES", "NO_BACKSLASH_ESCAPES"])

const LOCK_SECONDS = 60
const LOCK_INSTRUMENT = "wait/lock/metadata/sql/mdl"

/** What the open transaction has locked. Own reads of performance_schema are locks too. */
const LOCKED = `SELECT DISTINCT l.OBJECT_TYPE AS kind, l.OBJECT_SCHEMA AS namespace, l.OBJECT_NAME AS name
FROM performance_schema.metadata_locks l
WHERE l.OBJECT_TYPE IN ('TABLE', 'FUNCTION', 'PROCEDURE')
  AND l.OBJECT_SCHEMA <> 'performance_schema'
  AND l.OWNER_THREAD_ID = (
    SELECT t.THREAD_ID FROM performance_schema.threads t WHERE t.PROCESSLIST_ID = CONNECTION_ID()
  )`

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`

function query<T extends Row>(connection: Connection, sql: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    connection.query(sql, (error, rows) => (error ? reject(error) : resolve(rows as T[])))
  })
}

async function fieldsOf(connection: Connection, sql: string): Promise<readonly FieldInfo[]> {
  const statement = await new Promise<PreparedStatement>((resolve, reject) => {
    connection.prepare(sql, (error, prepared) => (error ? reject(error) : resolve(prepared)))
  })
  statement.close()
  return statement.columns
}

function render(file: ParsedFile): StatementText {
  const { sql, order } = renderSql(file, () => "?")
  return { sql, bind: order }
}

const isWord = (token: Token | undefined, word: string): boolean =>
  token?.kind === "word" && token.value.toUpperCase() === word

/** Whether a subquery or a common table expression goes by the name of a table. */
function isShadowed({ tokens }: ParsedFile, table: string): boolean {
  const wanted = table.toLowerCase()
  return tokens.some((token, i) => {
    if (
      (token.kind !== "word" && token.kind !== "quoted") ||
      token.value.toLowerCase() !== wanted
    ) {
      return false
    }
    const before = isWord(tokens[i - 1], "AS") ? tokens[i - 2] : tokens[i - 1]
    if (before?.value === ")" && before.kind === "punct") return true
    if (isWord(tokens[i + 1], "AS") && tokens[i + 2]?.value === "(") return true
    return (
      isWord(tokens[0], "WITH") && tokens[i + 1]?.value === "(" && !isWord(tokens[i - 1], "INTO")
    )
  })
}

class MysqlEngine implements SqlEngine {
  readonly version: string
  readonly #connection: Connection
  readonly #database: string
  readonly #schema: SchemaInfo
  readonly #flavor: MysqlFlavor
  readonly #name: string
  readonly #views: ReadonlySet<string>
  readonly #columns = new Map<string, FieldInfo>()

  constructor(parts: {
    readonly connection: Connection
    readonly database: string
    readonly schema: SchemaInfo
    readonly flavor: MysqlFlavor
    readonly version: string
    readonly views: ReadonlySet<string>
  }) {
    this.#connection = parts.connection
    this.#database = parts.database
    this.#schema = parts.schema
    this.#flavor = parts.flavor
    this.#name = NAMES[parts.flavor]
    this.version = parts.version
    this.#views = parts.views
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.#connection.end(() => resolve()))
  }

  async describe(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<EngineReport> {
    const statement = render(file)
    const outline = outlineOf(file)
    let fields = await this.#ask(file, () => fieldsOf(this.#connection, statement.sql))
    if (fields.length === 0 && this.#flavor === "mariadb") {
      const returned = returnedAsSelect(file, outline)
      if (returned !== undefined) {
        fields = await this.#ask(file, () => fieldsOf(this.#connection, returned))
      }
    }
    requireDeclared(file, declared, this.#name)
    const { tables, opaque } = await this.#touched(file, declared)
    const trusted = this.#flagHolds(file, tables)
    const columns: ReportedColumn[] = []
    for (const [i, field] of fields.entries()) {
      const source = await this.#sourceOf(field, file)
      columns.push({
        name: field.name,
        type: reportedType(field),
        source,
        notNull:
          isCertain(itemOfColumn(outline, i, fields.length), file) ||
          (trusted && source !== undefined && (field.flags & NOT_NULL_FLAG) !== 0),
      })
    }
    return {
      ...statement,
      params: file.params.map(() => ({ name: "", type: undefined, array: false })),
      columns,
      tables,
      opaque,
    }
  }

  async typeOfColumn(table: string, column: string): Promise<ReportedType> {
    return reportedType(await this.#fieldOf(table, column))
  }

  async #fieldOf(table: string, column: string): Promise<FieldInfo> {
    const key = JSON.stringify([table, column])
    let field = this.#columns.get(key)
    if (field === undefined) {
      const name = quoteIdentifier(this.#schema.tables[table]![column]!, "mysql")
      const from = quoteIdentifier(table, "mysql")
      ;[field] = await fieldsOf(this.#connection, `SELECT ${name} FROM ${from}`)
      this.#columns.set(key, field!)
    }
    return field!
  }

  /** A subquery can go by the name of a table, so the server's word is checked against the text. */
  async #sourceOf(
    field: FieldInfo,
    file: ParsedFile,
  ): Promise<{ table: string; column: string } | undefined> {
    if (field.schema !== this.#database || field.orgTable === "") return undefined
    if (hasWord(file, SET_OPERATIONS) || isShadowed(file, field.orgTable)) return undefined
    const table = this.#keyOf(field.orgTable)
    const column = columnKeyOf(this.#schema, table, field.orgName)
    if (column === undefined) return undefined
    return sameType(field, await this.#fieldOf(table, column)) ? { table, column } : undefined
  }

  /** The key of a table: a server on a file system without case may print it in small letters. */
  #keyOf(name: string): string {
    if (Object.hasOwn(this.#schema.tables, name)) return name
    const same = Object.keys(this.#schema.tables).filter(
      (key) => key.toLowerCase() === name.toLowerCase(),
    )
    return same.length === 1 ? same[0]! : name
  }

  /**
   * Whether the server's NOT NULL flag of a table column is the last word. Over one group of no
   * rows, under ROLLUP and through a view, or a subquery on the far side of an outer join, the flag
   * is that of the column and not of the value.
   */
  #flagHolds(file: ParsedFile, tables: readonly string[]): boolean {
    return (
      !hasWord(file, GROUPING) &&
      !hasWord(file, SET_OPERATIONS) &&
      !hasImplicitGroup(file, (name) => AGGREGATES.has(name)) &&
      !tables.some((table) => this.#views.has(table.toLowerCase())) &&
      !(hasOuterJoin(file) && countSelects(file.tokens) > 1)
    )
  }

  /**
   * EXPLAIN opens every table of the statement, and the locks say which they are. It runs nothing
   * but what the optimizer wants to know: a subquery, or a function of another database. So a query
   * is explained where nothing can be written, unless it locks rows, which is refused there.
   */
  async #touched(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<{ tables: string[]; opaque: boolean }> {
    const samples = new Map<string, string>()
    for (const [name, type] of declared) {
      const known = "table" in type ? await this.typeOfColumn(type.table, type.column) : type
      samples.set(name, SAMPLE[known.type ?? "string"])
    }
    const { sql } = renderSql(file, (param) => samples.get(file.params[param]!.name)!)
    const reads = verbOf(file) === "SELECT" && !hasWord(file, new Set(["FOR"]))
    await query(this.#connection, reads ? "START TRANSACTION READ ONLY" : "START TRANSACTION")
    try {
      await this.#ask(file, () => query(this.#connection, `EXPLAIN ${sql}`))
      const locked = await query<{ kind: string; namespace: string; name: string }>(
        this.#connection,
        LOCKED,
      )
      const tables = locked
        .filter(({ kind }) => kind === "TABLE")
        .map(({ namespace, name }) =>
          namespace === this.#database ? this.#keyOf(name) : `${namespace}.${name}`,
        )
      return {
        tables: [...new Set(tables)].sort(),
        opaque: locked.some(({ kind }) => kind !== "TABLE"),
      }
    } finally {
      await query(this.#connection, "ROLLBACK")
    }
  }

  async #ask<T>(file: ParsedFile, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      // The server refused the statement; anything without a SQL state never reached it.
      if ((error as { readonly sqlState?: unknown }).sqlState === undefined) throw error
      const message = messageOf(error).replaceAll(`${this.#database}.`, "")
      const names = [...message.matchAll(/'([^']+)'/g)].map((match) => match[1]!)
      throw problemNaming(message, names, file)
    }
  }
}

async function createSchema(
  connection: Connection,
  database: string,
  ddl: readonly string[],
  name: string,
): Promise<void> {
  const lock = literal(database)
  const [got] = await query(connection, `SELECT GET_LOCK(${lock}, ${LOCK_SECONDS}) AS locked`)
  if (Number(got!.locked) !== 1) {
    throw new EngineSetupError("url", `another process has been creating ${database} for a minute`)
  }
  try {
    const ready = await query(
      connection,
      `SELECT 1 FROM information_schema.tables WHERE table_schema = ${lock} AND table_name = '${READY}'`,
    )
    if (ready.length > 0) {
      await query(connection, `USE ${database}`)
      return
    }
    await query(connection, `DROP DATABASE IF EXISTS ${database}`)
    await query(connection, `CREATE DATABASE ${database}`)
    await query(connection, `USE ${database}`)
    for (const statement of ddl) {
      try {
        await query(connection, statement)
      } catch (error) {
        throw new EngineSetupError(
          "schema",
          `${name} refuses the schema: ${messageOf(error)} in ${statement}`,
        )
      }
    }
    await query(connection, `CREATE TABLE ${READY} (ready INT)`)
  } finally {
    await query(connection, `SELECT RELEASE_LOCK(${lock})`)
  }
}

/** The tables of a statement are read from the locks it takes, which the server must record. */
async function requireLockRecords(connection: Connection, name: string): Promise<void> {
  const enabled = await query(
    connection,
    `SELECT 1 FROM performance_schema.setup_instruments
     WHERE NAME = '${LOCK_INSTRUMENT}' AND ENABLED = 'YES' AND @@performance_schema = 1`,
  )
  if (enabled.length > 0) return
  throw new EngineSetupError(
    "url",
    `the ${name} server that describes SQL files must record its locks: start it with performance_schema=ON and performance-schema-instrument='${LOCK_INSTRUMENT}=ON'`,
  )
}

/** What `"` and `\\` mean is settled before the server is asked, so its mode must agree. */
function requireMode(mode: string, name: string): void {
  const other = mode.split(",").find((one) => OTHER_LETTERS.has(one))
  if (other === undefined) return
  throw new EngineSetupError(
    "url",
    `the ${name} server that describes SQL files has ${other} in its sql_mode, and sumak reads SQL files without it`,
  )
}

async function openMysql({ schema, load, flavor, url, id }: EngineOptions): Promise<SqlEngine> {
  const name = NAMES[flavor]
  let mysql2: Mysql2
  try {
    const module = (await load("mysql2")) as Mysql2 & { default?: Mysql2 }
    mysql2 = module.default ?? module
  } catch (error) {
    throw new EngineSetupError(
      "dialect",
      `SQL files for ${name} are checked with mysql2: add it to devDependencies (${messageOf(error)})`,
    )
  }
  const connection = mysql2.createConnection({ uri: url!, multipleStatements: false })
  // A lost connection fails the next query; without a listener it would end the process.
  connection.on("error", () => {})
  try {
    const [server] = await query<{ version: string; mode: string }>(
      connection,
      "SELECT VERSION() AS version, @@sql_mode AS mode",
    )
    const found: MysqlFlavor = /mariadb/i.test(server!.version) ? "mariadb" : "mysql"
    if (found !== flavor) {
      throw new EngineSetupError("flavor", `the server is ${NAMES[found]}, and flavor says ${name}`)
    }
    requireMode(server!.mode, name)
    await requireLockRecords(connection, name)
    const database = describeDatabase(id)
    await createSchema(connection, database, schema.ddl, name)
    const views = await query<{ name: string }>(
      connection,
      `SELECT table_name AS name FROM information_schema.views WHERE table_schema = ${literal(database)}`,
    )
    return new MysqlEngine({
      connection,
      database,
      schema,
      flavor,
      version: `${name} ${server!.version}`,
      views: new Set(views.map((view) => view.name.toLowerCase())),
    })
  } catch (error) {
    connection.destroy()
    throw error
  }
}

export const mysqlSqlFiles: SqlDialectModule = {
  name: "mysql",
  lex: {
    identifierQuotes: ["`"],
    stringQuotes: ["'", '"'],
    aliasQuotes: ['"'],
    backslash: "always",
    dollarQuotes: false,
    hashComments: true,
    nestedComments: false,
    arraySlices: false,
    spacedDashes: true,
    executableComment: /\/\*M?!/y,
    placeholder: /\?/y,
  },
  fold: (name) => name,
  dialect: (flavor) => mysqlDialect({ flavor }),
  server: { render },
  open: openMysql,
}
