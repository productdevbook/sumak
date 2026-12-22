import { mssqlDialect } from "../../dialect/mssql.ts"
import { splitTableKey } from "../../schema/table-key.ts"
import { quoteIdentifier } from "../../utils/identifier.ts"
import { GROUPING, hasWord, isCertain, isColumn, SET_OPERATIONS, verbOf } from "../certain.ts"
import { describeDatabase, EngineSetupError, READY } from "../engine.ts"
import type {
  DeclaredType,
  EngineOptions,
  EngineReport,
  ReportedColumn,
  ReportedType,
  SqlDialectModule,
  SqlEngine,
  StatementText,
} from "../engine.ts"
import { problemNaming } from "../locate.ts"
import { itemOfColumn, outlineOf } from "../outline.ts"
import { renderSql } from "../parse.ts"
import type { ParsedFile, RenderedSql } from "../parse.ts"
import { SqlFileProblem } from "../problem.ts"
import { columnKeyOf } from "../schema-info.ts"
import type { SchemaInfo } from "../schema-info.ts"
import { poolConfig } from "./connect.ts"
import { assertOneStatement } from "./one-statement.ts"
import { DECLARED, reportedType } from "./types.ts"

interface Request {
  input(name: string, value: unknown): Request
  query(sql: string): Promise<{ recordset?: readonly unknown[] }>
  batch(sql: string): Promise<unknown>
}

interface Requester {
  request(): Request
}

interface Pool extends Requester {
  connect(): Promise<unknown>
  close(): Promise<unknown>
  on(event: "error", listener: () => void): unknown
}

interface Transaction extends Requester {
  begin(): Promise<unknown>
  rollback(): Promise<unknown>
}

/** What this module uses of the `mssql` package. */
export interface Mssql {
  readonly ConnectionPool: {
    new (config: unknown): Pool
    parseConnectionString(text: string): object
  }
  readonly Transaction: new (pool: Pool) => Transaction
}

interface DescribedResult {
  readonly name: string | null
  readonly is_hidden: boolean
  readonly is_nullable: boolean
  readonly system_type_name: string | null
  readonly user_type_name: string | null
  readonly source_database: string | null
  readonly source_schema: string | null
  readonly source_table: string | null
  readonly source_column: string | null
}

interface Reference {
  readonly database: string | null
  readonly server: string | null
  readonly namespace: string | null
  readonly name: string
  readonly kind: string
  readonly type: string | null
}

const LOCK_MILLISECONDS = 60_000
const STATEMENT = "sumak_statement"

const RESULT = `EXEC sys.sp_describe_first_result_set
  @tsql = @statement, @params = @types, @browse_information_mode = @mode`

const PARAMETERS = `EXEC sys.sp_describe_undeclared_parameters
  @tsql = @statement, @params = @types`

/** The names of the catalog: `referenced_entity_name` has the letters the statement is written in. */
const REFERENCES = `SELECT DISTINCT e.referenced_server_name AS server,
  e.referenced_database_name AS [database],
  COALESCE(OBJECT_SCHEMA_NAME(e.referenced_id), e.referenced_schema_name) AS namespace,
  COALESCE(o.name, e.referenced_entity_name) AS name, e.referenced_class_desc AS kind, o.type AS type
FROM sys.dm_sql_referenced_entities(@object, 'OBJECT') e
LEFT JOIN sys.all_objects o ON o.object_id = e.referenced_id`

/** `sys.objects.type` of what has rows: tables, views, system tables. */
const READABLE: ReadonlySet<string> = new Set(["U", "V", "S"])
/** These read what their arguments say, and the server lists no table for them. */
const READS_ARGUMENTS: ReadonlySet<string> = new Set([
  "OPENQUERY",
  "OPENROWSET",
  "OPENDATASOURCE",
  "CHANGETABLE",
  "CONTAINSTABLE",
  "FREETEXTTABLE",
])

/** "The metadata could not be determined": the reason is in the errors before it. */
const UNDETERMINED = 11501

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const literal = (text: string): string => `N'${text.replaceAll("'", "''")}'`
const quoted = (name: string): string => quoteIdentifier(name, "mssql")

function render(file: ParsedFile): StatementText & { readonly original: RenderedSql["original"] } {
  assertOneStatement(file)
  const { sql, original } = renderSql(file, (param) => `@p${param}`)
  return {
    // MERGE is the one statement that must end with a semicolon.
    sql: verbOf(file) === "MERGE" ? `${sql};` : sql,
    bind: file.params.map((_, i) => i),
    original,
  }
}

interface ServerError {
  readonly message: string
  readonly number?: number
  readonly lineNumber?: number
  readonly precedingErrors?: readonly ServerError[]
}

/** The error of a statement, on the line the server names. */
function problemOf(error: unknown, sent: RenderedSql, file: ParsedFile): unknown {
  const outer = error as ServerError
  if (typeof outer.number !== "number") return error
  const reasons = [...(outer.precedingErrors ?? []), outer]
  const { message, lineNumber = 1 } = reasons.find((e) => e.number !== UNDETERMINED) ?? outer
  const starts = [0, ...[...sent.sql.matchAll(/\n/g)].map((match) => match.index + 1)]
  const from = sent.original(starts[lineNumber - 1] ?? 0)
  const to = starts[lineNumber] === undefined ? Infinity : sent.original(starts[lineNumber]!)
  const onLine = file.tokens.filter((token) => token.start >= from && token.start < to)
  const names = [...message.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => m[1] ?? m[2]!)
  return problemNaming(message, names, file, onLine.length > 0 ? onLine : file.tokens)
}

class MssqlEngine implements SqlEngine {
  readonly version: string
  readonly #pool: Pool
  readonly #mssql: Mssql
  readonly #schema: SchemaInfo

  constructor(mssql: Mssql, pool: Pool, version: string, schema: SchemaInfo) {
    this.#mssql = mssql
    this.#pool = pool
    this.version = version
    this.#schema = schema
  }

  async close(): Promise<void> {
    await this.#pool.close()
  }

  async describe(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<EngineReport> {
    const { sql, bind, original } = render(file)
    const types = await this.#parameterTypes(file, declared)
    const list = types.map((type, i) => `@p${i} ${type}`).join(", ")
    const sent = { sql, order: bind, original }
    let results: DescribedResult[]
    try {
      results = await this.#results(sql, list, 0)
    } catch (error) {
      throw problemOf(error, sent, file)
    }
    const origins = await this.#origins(sql, list, results.length)
    const { tables, opaque } = await this.#touched(sql, list)
    const outline = outlineOf(file, "OUTPUT")
    // The server knows what an outer join does to a column; what it says of these is not documented.
    const trusted =
      !hasWord(file, GROUPING) && !hasWord(file, SET_OPERATIONS) && verbOf(file) !== "MERGE"
    return {
      sql,
      bind,
      params: types.map(reportedType),
      columns: results.map((result, i): ReportedColumn => {
        const item = itemOfColumn(outline, i, results.length)
        const origin = origins[i]
        const source = origin === undefined ? undefined : this.#sourceOf(origin)
        const never = !result.is_nullable && origin?.is_nullable !== true
        return {
          name: result.name === null || result.name === "" ? undefined : result.name,
          type: reportedType(result.system_type_name ?? result.user_type_name ?? "unknown"),
          source,
          notNull:
            isCertain(item, file) || (trusted && never && (source !== undefined || isColumn(item))),
        }
      }),
      tables,
      opaque: opaque || hasWord(file, READS_ARGUMENTS),
    }
  }

  async typeOfColumn(table: string, column: string): Promise<ReportedType> {
    return reportedType(await this.#columnType(table, column))
  }

  async #columnType(table: string, column: string): Promise<string> {
    const { schema, name } = splitTableKey(table)
    const from = `${quoted(schema ?? "dbo")}.${quoted(name)}`
    const [result] = await this.#results(
      `SELECT ${quoted(this.#schema.tables[table]![column]!)} FROM ${from}`,
      "",
      0,
    )
    return result!.system_type_name ?? result!.user_type_name ?? "unknown"
  }

  async #results(sql: string, types: string, mode: 0 | 1): Promise<DescribedResult[]> {
    const { recordset = [] } = await this.#pool
      .request()
      .input("statement", sql)
      .input("types", types === "" ? null : types)
      .input("mode", mode)
      .query(RESULT)
    return (recordset as DescribedResult[]).filter((result) => !result.is_hidden)
  }

  /** The table columns behind the result: only the browse mode tells, and not for every statement. */
  async #origins(sql: string, types: string, count: number): Promise<DescribedResult[]> {
    if (count === 0) return []
    try {
      const origins = await this.#results(sql, types, 1)
      return origins.length === count ? origins : []
    } catch {
      return []
    }
  }

  #sourceOf(origin: DescribedResult): { table: string; column: string } | undefined {
    const { source_schema: namespace, source_table: name, source_column: column } = origin
    if (name === null || column === null) return undefined
    const table = this.#keyOf(namespace, name)
    const key = columnKeyOf(this.#schema, table, column)
    return key === undefined ? undefined : { table, column: key }
  }

  #keyOf(namespace: string | null, name: string): string {
    const qualified = `${namespace ?? "dbo"}.${name}`
    if (Object.hasOwn(this.#schema.tables, qualified)) return qualified
    return namespace === null || namespace === "dbo" ? name : qualified
  }

  /**
   * The type of each parameter. The server infers a parameter only where it is used once, so each
   * place is asked for on its own; where it cannot tell, the header lines do.
   */
  async #parameterTypes(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<string[]> {
    if (file.params.length === 0) return []
    try {
      return await this.#inferred(file, new Map())
    } catch (error) {
      if (declared.size === 0 || !(error instanceof SqlFileProblem)) throw error
    }
    const written = new Map<string, string>()
    for (const [name, type] of declared) {
      written.set(
        name,
        "table" in type ? await this.#columnType(type.table, type.column) : DECLARED[type.type],
      )
    }
    return this.#inferred(file, written)
  }

  async #inferred(file: ParsedFile, written: ReadonlyMap<string, string>): Promise<string[]> {
    const nameOf = (param: number): string => file.params[param]!.name
    let place = 0
    const sent = renderSql(file, (param) =>
      written.has(nameOf(param)) ? `@p${param}` : `@o${place++}`,
    )
    const open = sent.order.filter((param) => !written.has(nameOf(param)))
    const known = file.params.flatMap(({ name }, i) =>
      written.has(name) ? [`@p${i} ${written.get(name)}`] : [],
    )
    const found = new Map<number, string>()
    if (open.length > 0) {
      const end = verbOf(file) === "MERGE" ? ";" : ""
      for (const { name, type } of await this.#undeclared(
        sent,
        end,
        known.join(", "),
        file,
        open,
      )) {
        const param = open[Number(name.slice(2))]!
        const other = found.get(param)
        if (other !== undefined && reportedType(other).type !== reportedType(type).type) {
          throw this.#undecided(file, param)
        }
        if (other === undefined) found.set(param, type)
      }
    }
    return file.params.map(({ name }, i) => {
      const type = written.get(name) ?? found.get(i)
      if (type === undefined) throw this.#undecided(file, i)
      return type
    })
  }

  async #undeclared(
    sent: RenderedSql,
    end: string,
    known: string,
    file: ParsedFile,
    open: readonly number[],
  ): Promise<{ name: string; type: string }[]> {
    try {
      const { recordset = [] } = await this.#pool
        .request()
        .input("statement", sent.sql + end)
        .input("types", known === "" ? null : known)
        .query(PARAMETERS)
      return (recordset as { name: string; suggested_system_type_name: string | null }[]).flatMap(
        ({ name, suggested_system_type_name: type }) => (type === null ? [] : [{ name, type }]),
      )
    } catch (error) {
      const problem = problemOf(error, sent, file)
      const place = problem instanceof SqlFileProblem && /@o(\d+)/.exec(problem.message)
      throw place ? this.#undecided(file, open[Number(place[1])]!) : problem
    }
  }

  #undecided(file: ParsedFile, param: number): SqlFileProblem {
    const { name, occurrences } = file.params[param]!
    return new SqlFileProblem(
      `SQL Server cannot tell the type of :${name}; declare it: -- @param ${name} type`,
      occurrences[0]!,
    )
  }

  /** The server lists what a procedure with the statement reads; the procedure is never kept. */
  async #touched(sql: string, types: string): Promise<{ tables: string[]; opaque: boolean }> {
    const transaction = new this.#mssql.Transaction(this.#pool)
    await transaction.begin()
    try {
      const name = `${STATEMENT}_${Math.random().toString(36).slice(2)}`
      await transaction.request().batch(`CREATE PROCEDURE dbo.${name} ${types} AS\n${sql}`)
      const tables = new Set<string>()
      let opaque = false
      const queue = [`dbo.${name}`]
      const seen = new Set(queue)
      for (let object = queue.pop(); object !== undefined; object = queue.pop()) {
        const { recordset = [] } = await transaction
          .request()
          .input("object", object)
          .query(REFERENCES)
        for (const reference of recordset as Reference[]) {
          if (reference.kind !== "OBJECT_OR_COLUMN") continue
          const type = reference.type?.trim()
          if (
            reference.server !== null ||
            reference.database !== null ||
            type === undefined ||
            !READABLE.has(type)
          ) {
            opaque = true
            continue
          }
          tables.add(this.#keyOf(reference.namespace, reference.name))
          const view = `${quoted(reference.namespace ?? "dbo")}.${quoted(reference.name)}`
          if (type === "V" && reference.namespace !== "sys" && !seen.has(view)) {
            seen.add(view)
            queue.push(view)
          }
        }
      }
      return { tables: [...tables].sort(), opaque }
    } finally {
      await transaction.rollback()
    }
  }
}

async function createSchema(
  mssql: Mssql,
  config: object,
  database: string,
  ddl: readonly string[],
): Promise<void> {
  const master = new mssql.ConnectionPool({ ...config, database: "master" })
  master.on("error", () => {})
  try {
    await master.connect()
    const one = async (sql: string): Promise<Readonly<Record<string, unknown>>> =>
      (await master.request().query(sql)).recordset![0] as Readonly<Record<string, unknown>>
    const lock = await one(`DECLARE @got int
EXEC @got = sp_getapplock @Resource = ${literal(database)}, @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = ${LOCK_MILLISECONDS}
SELECT @got AS got`)
    if ((lock.got as number) < 0) {
      throw new EngineSetupError(
        "url",
        `another process has been creating ${database} for a minute`,
      )
    }
    const { ready } = await one(`SELECT OBJECT_ID('${database}.dbo.${READY}') AS ready`)
    if (ready !== null) return
    await master
      .request()
      .batch(`IF DB_ID('${database}') IS NOT NULL DROP DATABASE ${quoted(database)}`)
    await master.request().batch(`CREATE DATABASE ${quoted(database)}`)
    const pool = new mssql.ConnectionPool({ ...config, database })
    pool.on("error", () => {})
    try {
      await pool.connect()
      for (const statement of ddl) {
        try {
          await pool.request().batch(statement)
        } catch (error) {
          throw new EngineSetupError(
            "schema",
            `SQL Server refuses the schema: ${messageOf(error)} in ${statement}`,
          )
        }
      }
      await pool.request().batch(`CREATE TABLE dbo.${READY} (ready int)`)
    } finally {
      await pool.close()
    }
  } finally {
    // The lock goes with the connection.
    await master.close()
  }
}

async function openMssql({ schema, load, url, id }: EngineOptions): Promise<SqlEngine> {
  let mssql: Mssql
  try {
    const module = (await load("mssql")) as Mssql & { default?: Mssql }
    mssql = module.default ?? module
  } catch (error) {
    throw new EngineSetupError(
      "dialect",
      `SQL files for SQL Server are checked with mssql: add it to devDependencies (${messageOf(error)})`,
    )
  }
  const config = { ...poolConfig(url!, mssql), pool: { max: 1, min: 0 } }
  const database = describeDatabase(id)
  await createSchema(mssql, config, database, schema.ddl)
  const pool = new mssql.ConnectionPool({ ...config, database })
  pool.on("error", () => {})
  await pool.connect()
  const { recordset } = await pool
    .request()
    .query("SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS version")
  const { version } = recordset![0] as { version: string }
  return new MssqlEngine(mssql, pool, `SQL Server ${version}`, schema)
}

export const mssqlSqlFiles: SqlDialectModule = {
  name: "mssql",
  lex: {
    identifierQuotes: ['"', "["],
    stringQuotes: ["'"],
    backslash: "never",
    dollarQuotes: false,
    hashComments: false,
    nestedComments: true,
    arraySlices: false,
    placeholder: /(?<!@)@(?!@)[\w#$]+/y,
  },
  fold: (name) => name,
  dialect: () => mssqlDialect(),
  returning: "OUTPUT",
  server: {
    render: (file) => {
      const { sql, bind } = render(file)
      return { sql, bind }
    },
  },
  open: openMssql,
}
