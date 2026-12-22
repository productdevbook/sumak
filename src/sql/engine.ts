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

/** What the database says about one statement. */
export interface EngineReport {
  readonly sql: string
  readonly bind: readonly number[]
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
}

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
  readonly dialect: () => Dialect
  readonly open: (options: EngineOptions) => Promise<SqlEngine>
}
