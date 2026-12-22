import type { RawNode } from "../ast/nodes.ts"
import type { Dialect } from "../dialect/types.ts"
import { runExecute, runFirst, runOne, runQuery } from "../driver/execute.ts"
import type { OneOptions, RowTransformer, RunOptions } from "../driver/execute.ts"
import { applyResultPlan, decoderOf } from "../driver/result-plan.ts"
import type { ResultPlan } from "../driver/result-plan.ts"
import type { ExecuteResult, Row } from "../driver/types.ts"
import {
  InvalidConfigError,
  InvalidParameterError,
  ResultDecodeError,
  RowScopeError,
} from "../errors.ts"
import {
  arrayCodec,
  bigintCodec,
  bigintNumberCodec,
  booleanCodec,
  dateCodec,
  encodeParam,
  jsonCodec,
  measureCodec,
  numericCodec,
  numericNumberCodec,
  timestamptzCodec,
  uuidCodec,
} from "../schema/codec.ts"
import type { Codec } from "../schema/codec.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import type { InsertType, SelectType } from "../schema/types.ts"
import type { Sumak } from "../sumak.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import type { SqlFileCodec, SqlFileSource, SqlFileType } from "./source.ts"

/**
 * What a SQL file takes as its first argument: a `sumak()` instance of the file's dialect, or the
 * one a transaction hands out.
 *
 * ```ts
 * import type { SqlFileDb } from "sumak/sql"
 *
 * const target: SqlFileDb<"pg"> = db
 * ```
 */
export interface SqlFileDb<D extends SQLDialect = SQLDialect> {
  readonly dialect: Dialect<D>
  dialectName(): D
}

/**
 * The statement of a SQL file with its parameters. Nothing is sent until one of its methods runs it.
 *
 * ```ts
 * import type { SqlFileQuery } from "sumak/sql"
 *
 * async function names(query: SqlFileQuery<{ name: string }>): Promise<string[]> {
 *   return (await query.many()).map((row) => row.name)
 * }
 * ```
 */
export interface SqlFileQuery<R> {
  /** Compiles the statement to `{ sql, params }`. */
  toSQL(): CompiledQuery
  /** Every row. */
  many(options?: RunOptions): Promise<R[]>
  /** The one row; throws `NotFoundError` or `TooManyRowsError` when there is not exactly one. */
  one(options?: OneOptions): Promise<R>
  /** The first row, or `null`. */
  first(options?: RunOptions): Promise<R | null>
  /** Runs a statement for its effect. */
  exec(options?: RunOptions): Promise<ExecuteResult>
}

/**
 * The function a `.sql` file exports. It takes the parameters only when the file has some.
 *
 * ```ts
 * import type { SqlFile } from "sumak/sql"
 *
 * declare const userName: SqlFile<{ id: number }, { name: string }, "pg">
 * const row = await userName(db, { id: 1 }).first()
 * ```
 */
export type SqlFile<P, R, D extends SQLDialect = SQLDialect> = [keyof P] extends [never]
  ? (db: SqlFileDb<D>) => SqlFileQuery<R>
  : (db: SqlFileDb<D>, params: P) => SqlFileQuery<R>

type ColumnOf<S extends AnySchema, T extends string, K extends string> = T extends keyof S["__db"]
  ? K extends keyof S["__db"][T]
    ? S["__db"][T][K]
    : never
  : never

/**
 * What a result column of a SQL file holds when it reads the column `K` of the table `T`, without
 * its null.
 *
 * ```ts
 * import type { SqlColumnValue } from "sumak/sql"
 *
 * const name: SqlColumnValue<typeof schema, "users", "name"> = "Ada"
 * ```
 */
export type SqlColumnValue<S extends AnySchema, T extends string, K extends string> = NonNullable<
  SelectType<ColumnOf<S, T, K>>
>

/**
 * What a parameter of a SQL file declared as the column `K` of the table `T` takes, without its null.
 *
 * ```ts
 * import type { SqlParamValue } from "sumak/sql"
 *
 * const id: SqlParamValue<typeof schema, "users", "id"> = 1
 * ```
 */
export type SqlParamValue<S extends AnySchema, T extends string, K extends string> = NonNullable<
  [InsertType<ColumnOf<S, T, K>>] extends [never]
    ? SelectType<ColumnOf<S, T, K>>
    : InsertType<ColumnOf<S, T, K>>
>

type Instance = Sumak<AnySchema>

const numberCodec: Codec<number> = {
  name: "number",
  encode: (value) => value,
  decode: (value, dialect) =>
    typeof value === "number" ? value : measureCodec.decode(value, dialect),
}

const CODECS: Readonly<Record<SqlFileCodec, Codec | undefined>> = {
  boolean: booleanCodec as Codec,
  number: numberCodec as Codec,
  bigint: bigintCodec as Codec,
  numeric: numericCodec() as Codec,
  string: undefined,
  date: dateCodec as Codec,
  timestamp: timestamptzCodec as Codec,
  bytes: undefined,
  json: jsonCodec,
  uuid: uuidCodec as Codec,
  "bigint:number": bigintNumberCodec as Codec,
  "numeric:number": numericNumberCodec as Codec,
}

interface BoundType {
  readonly codec: Codec | undefined
  readonly table: string | undefined
}

/** How this instance reads and writes a value of the file. */
function bindType(type: SqlFileType, source: SqlFileSource, schema: AnySchema): BoundType {
  if ("codec" in type) {
    const codec = CODECS[type.codec]
    return {
      codec: type.array === true ? (arrayCodec(codec, 1) as Codec) : codec,
      table: undefined,
    }
  }
  const table = Object.hasOwn(schema.normalized, type.table)
    ? schema.normalized[type.table]
    : undefined
  if (table === undefined || !Object.hasOwn(table.columns, type.column)) {
    throw new InvalidConfigError(
      `${source.file} was compiled for a schema with the column "${type.table}.${type.column}", which the schema of this instance does not have; compile the file again`,
      "schema",
    )
  }
  return { codec: table.columns[type.column]!._def.codec, table: type.table }
}

/** A SQL file against the schema of one instance. */
interface Prepared {
  readonly params: readonly (Codec | undefined)[]
  readonly plan: ResultPlan
  readonly required: readonly string[]
}

function prepare(source: SqlFileSource, schema: AnySchema): Prepared {
  let bigint = false
  const columns: { key: string; decode: (value: unknown) => unknown }[] = []
  for (const { name, type } of source.columns) {
    const { codec, table } = bindType(type, source, schema)
    if (codec?.name.startsWith("bigint")) bigint = true
    const decode = decoderOf({ codec, table, column: name }, source.dialect)
    if (decode !== undefined) columns.push({ key: name, decode })
  }
  return {
    params: source.params.map((param) => bindType(param.type, source, schema).codec),
    plan: { columns, bigint, nested: [] },
    required: source.columns.filter((column) => column.required).map((column) => column.name),
  }
}

function assertRequired(rows: readonly Row[], required: readonly string[]): void {
  for (const row of rows) {
    for (const column of required) {
      if (row[column] !== null && row[column] !== undefined) continue
      throw new ResultDecodeError({
        codec: "not null",
        reason: 'the value is null and the SQL file marks the column with "!"',
        column,
      })
    }
  }
}

/** Raw SQL carries no filter of a row-scoping plugin, so a file on its tables is refused. */
function assertScoped(db: Instance, source: SqlFileSource): void {
  if (source.unscoped !== undefined && source.unscoped.trim() !== "") return
  const way =
    "say why that is right with -- @unscoped and a reason, or write the query with the builder"
  for (const { plugin, tables } of db.rowScopes()) {
    const table = tables.find((name) => source.tables.includes(name))
    if (table !== undefined) {
      throw new RowScopeError({
        plugin,
        table,
        reason: `the SQL file ${source.file} uses it without the plugin's filter; ${way}`,
      })
    }
    if (source.opaque && tables.length > 0) {
      throw new RowScopeError({
        plugin,
        table: source.file,
        reason: `the file calls a function that can read tables the database does not report; ${way}`,
      })
    }
  }
}

function bindValues(source: SqlFileSource, codecs: Prepared["params"], given: unknown): unknown[] {
  const values = (given ?? {}) as Readonly<Record<string, unknown>>
  return source.bind.map((at, i) => {
    const { name, nullable } = source.params[at]!
    const value = Object.hasOwn(values, name) ? values[name] : undefined
    if (value === undefined || (value === null && !nullable)) {
      throw new InvalidParameterError({
        position: i + 1,
        message: `parameter "${name}" of ${source.file} is ${value === null ? "null" : "missing"}`,
      })
    }
    return encodeParam(value, codecs[at], source.dialect, i + 1, name)
  })
}

/** The path as a query label, which holds only characters that are safe in a SQL comment. */
function labelOf(file: string): string {
  return file.replaceAll(/[^A-Za-z0-9 _.:/-]/g, "_").slice(-128)
}

class Query<R> implements SqlFileQuery<R> {
  readonly #db: Instance
  readonly #node: RawNode
  readonly #transform: RowTransformer

  constructor(db: Instance, node: RawNode, { plan, required }: Prepared) {
    this.#db = db
    this.#node = node
    this.#transform = (rows) => {
      assertRequired(rows, required)
      return db.transformResult(applyResultPlan(plan, rows), { raw: true })
    }
    if (plan.bigint) this.#transform.hints = { bigint: true }
  }

  toSQL(): CompiledQuery {
    return this.#db.compile(this.#node)
  }

  async many(options?: RunOptions): Promise<R[]> {
    const db = this.#db
    const rows = await runQuery(
      db.driver(),
      this.toSQL(),
      this.#transform,
      options,
      db.runContext(),
    )
    return rows as R[]
  }

  async one(options?: OneOptions): Promise<R> {
    const db = this.#db
    const row = await runOne(db.driver(), this.toSQL(), this.#transform, options, db.runContext())
    return row as R
  }

  async first(options?: RunOptions): Promise<R | null> {
    const db = this.#db
    const row = await runFirst(db.driver(), this.toSQL(), this.#transform, options, db.runContext())
    return row as R | null
  }

  async exec(options?: RunOptions): Promise<ExecuteResult> {
    const db = this.#db
    return await runExecute(db.driver(), this.toSQL(), options, db.runContext())
  }
}

/**
 * The function a compiled `.sql` file exports. A build writes this call; the types come from the
 * content mapper, so there is no reason to write one by hand.
 *
 * On an instance with `multiTenant`, `caslAuthz` or `softDelete`, calling a file that uses one of
 * their tables throws `RowScopeError` unless the file says `-- @unscoped` and why.
 *
 * ```ts
 * import { sqlFile } from "sumak/sql"
 *
 * const userName = sqlFile<{ id: number }, { name: string }, "pg">({
 *   file: "src/user-name.sql",
 *   dialect: "pg",
 *   sql: "SELECT name FROM users WHERE id = $1",
 *   bind: [0],
 *   params: [{ name: "id", type: { table: "users", column: "id" }, nullable: false }],
 *   columns: [{ name: "name", type: { table: "users", column: "name" } }],
 *   tables: ["users"],
 *   opaque: false,
 * })
 * userName(db, { id: 1 }).toSQL()
 * // SELECT name FROM users WHERE id = $1
 * // params: [1]
 * ```
 */
export function sqlFile<P, R, D extends SQLDialect = SQLDialect>(
  source: SqlFileSource,
): SqlFile<P, R, D> {
  const prepared = new WeakMap<AnySchema, Prepared>()
  const label = labelOf(source.file)
  const call = (target: SqlFileDb, params?: P): SqlFileQuery<R> => {
    const db = target as Instance
    if (db.dialectName() !== source.dialect) {
      throw new InvalidConfigError(
        `${source.file} is written for ${source.dialect}, and this instance is ${db.dialectName()}`,
        "dialect",
      )
    }
    assertScoped(db, source)
    let own = prepared.get(db.definition)
    if (own === undefined) prepared.set(db.definition, (own = prepare(source, db.definition)))
    const node: RawNode = Object.freeze({
      type: "raw",
      sql: source.sql,
      params: bindValues(source, own.params, params),
      label,
    })
    return new Query<R>(db, node, own)
  }
  return call as unknown as SqlFile<P, R, D>
}
