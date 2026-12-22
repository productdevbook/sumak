import type { Dialect } from "../dialect/types.ts"
import { InvalidConfigError } from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import type { ParsedFile } from "./parse.ts"
import type { SchemaInfo } from "./schema-info.ts"
import type { SqlTypeName } from "./source.ts"
import type { LexRules } from "./tokenize.ts"

/** A type as the database reports it. */
export interface ReportedType {
  /** What the database calls it, for messages. */
  readonly name: string
  /** `undefined` when sumak has no value for this type. */
  readonly type: SqlTypeName | undefined
  readonly array: boolean
  /** The labels of an enum. */
  readonly labels?: readonly string[]
  /** What else a header line may call it: the database has no type of its own for these. */
  readonly also?: readonly SqlTypeName[]
}

export interface ReportedColumn {
  /** `undefined` when the statement gives it no name. */
  readonly name: string | undefined
  readonly type: ReportedType
  /** The column of the schema whose value it is, by its keys. */
  readonly source: { readonly table: string; readonly column: string } | undefined
  /** It is proven never to be null. */
  readonly notNull: boolean
}

/** The statement as it is sent, and the parameter each placeholder binds. */
export interface StatementText {
  readonly sql: string
  readonly bind: readonly number[]
}

/** What the database says about one statement. */
export interface EngineReport extends StatementText {
  readonly params: readonly ReportedType[]
  readonly columns: readonly ReportedColumn[]
  readonly tables: readonly string[]
  readonly opaque: boolean
}

/** The type a header line declares, with a `table.column` found in the schema. */
export type DeclaredType =
  | { readonly type: SqlTypeName; readonly array: boolean }
  | { readonly table: string; readonly column: string }

/** A database that holds the schema and describes statements on it. */
export interface SqlEngine {
  /** What it is, for the cache identity of a project. */
  readonly version: string
  /** Throws `SqlFileProblem` for a statement the database refuses. */
  describe(file: ParsedFile, declared: ReadonlyMap<string, DeclaredType>): Promise<EngineReport>
  typeOfColumn(table: string, column: string): Promise<ReportedType>
  close(): Promise<void>
}

export interface EngineOptions {
  readonly schema: SchemaInfo
  /** Imports a package of the project. */
  readonly load: (name: string) => Promise<unknown>
  /** Which server the MySQL dialect is for. */
  readonly flavor: MysqlFlavor
  /** Where the server is, for a dialect that needs one. */
  readonly url?: string
  /** Names the schema: the same one has the same name on every machine. */
  readonly id: string
}

export type MysqlFlavor = "mysql" | "mariadb"

/** The database on a server that holds the schema. sumak drops no database without this prefix. */
export const describeDatabase = (id: string): string => `sumak_describe_${id.slice(0, 16)}`

/** The table that says the database holds the whole schema. */
export const READY = "sumak_describe_ready"

/** The database cannot be set up; `option` is the mapper option to report it on. */
export class EngineSetupError extends InvalidConfigError {
  constructor(option: string, message: string) {
    super(message, option)
    this.name = "EngineSetupError"
  }
}

/** All that is particular to one dialect. */
export interface SqlDialectModule {
  readonly name: SQLDialect
  readonly lex: LexRules
  /** What the database makes of an identifier written without quotes. */
  readonly fold: (name: string) => string
  readonly dialect: (flavor: MysqlFlavor) => Dialect
  /** The clause that gives a write result columns; `RETURNING` when left out. */
  readonly returning?: "OUTPUT"
  /** Set when describing needs a server: the statement as it is sent, which needs none. */
  readonly server?: { readonly render: (file: ParsedFile) => StatementText }
  readonly open: (options: EngineOptions) => Promise<SqlEngine>
}
