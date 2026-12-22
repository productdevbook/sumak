import type { Fts5Options, PartitionBy, PartitionDef } from "../schema/table.ts"

/**
 * A column as read from `information_schema` / driver metadata.
 *
 * sumak's introspection normalises the four dialects into this shared
 * shape before handing it to the schema-code generator. Values are
 * best-effort — not every dialect exposes every attribute, and anything
 * unknown is left undefined so the generator can emit the plain form.
 */
export interface IntrospectedColumn {
  /** Column name as the server reports it (already unquoted). */
  readonly name: string
  /**
   * Data type in sumak's vocabulary — already lowercased and normalised
   * (`serial`, `bigint`, `text`, `timestamptz`, …). The introspector for
   * each dialect does the dialect→sumak mapping; the generator emits
   * the corresponding column factory (`serial()`, `bigint()`, …).
   */
  readonly dataType: string
  readonly nullable: boolean
  /** The arguments of the type, as `1536` in `vector(1536)` and `"Point"` in `geometry(Point,4326)`. */
  readonly typeArgs?: readonly (number | string)[]
  /** Set on PostgreSQL when the column is an array: the dimensions `pg_attribute.attndims` holds; `dataType` is then the element's. */
  readonly arrayDims?: number
  /** Set when no column factory exists for the database type; `dataType` and this hold its name, and the generated code declares a `customType`. */
  readonly customType?: string
  /** Set when the column's type is one of {@link IntrospectedSchema.enums}; `dataType` then holds the enum's name. */
  readonly enumName?: string
  /** MySQL integer types: the column is `UNSIGNED`. */
  readonly unsigned?: boolean
  /** The values a text column is limited to: a MySQL ENUM, or a CHECK of the shape `oneOf` prints. */
  readonly oneOf?: readonly string[]
  /** The collation of a text column, when it is not the default one. */
  readonly collation?: string
  /** MySQL and MariaDB: the column has `ON UPDATE CURRENT_TIMESTAMP`. */
  readonly onUpdateNow?: boolean
  readonly isPrimaryKey: boolean
  readonly isUnique: boolean
  /** PostgreSQL: the unique constraint is `NULLS NOT DISTINCT`. */
  readonly uniqueNullsNotDistinct?: boolean
  /** PostgreSQL: the unique constraint is `DEFERRABLE`; `initiallyDeferred` when it is checked at commit. */
  readonly uniqueDeferrable?: { readonly initiallyDeferred: boolean }
  readonly defaultExpression?: string
  /** The default as SQL text a DEFAULT clause accepts. The generator uses it for a default that is not a literal it knows. */
  readonly defaultSql?: string
  /** The expression of a generated column, and whether the database stores its value. */
  readonly generated?: { readonly expression: string; readonly stored: boolean }
  /** PostgreSQL: the text of `COMMENT ON COLUMN`. */
  readonly comment?: string
  /** An identity column; `startWith` and `incrementBy` are set only when they are not 1. */
  readonly identity?: {
    readonly kind: "always" | "byDefault"
    readonly startWith?: string
    readonly incrementBy?: string
  }
  readonly references?: {
    readonly table: string
    readonly column: string
    readonly onDelete?: string
    readonly onUpdate?: string
    readonly deferrable?: { readonly initiallyDeferred: boolean }
  }
}

/**
 * Table-level constraints the introspector was able to recover. Columns
 * carry their own `isPrimaryKey` / `isUnique` flags for the common
 * single-column shapes, but composite keys, named CHECKs, and named /
 * composite FKs only make sense at table scope — they land here.
 */
export interface IntrospectedConstraints {
  readonly primaryKey?: { readonly name?: string; readonly columns: readonly string[] }
  readonly uniques?: ReadonlyArray<{
    readonly name?: string
    readonly columns: readonly string[]
    readonly nullsNotDistinct?: boolean
    readonly deferrable?: { readonly initiallyDeferred: boolean }
  }>
  readonly checks?: ReadonlyArray<{ readonly name?: string; readonly expression: string }>
  readonly foreignKeys?: ReadonlyArray<{
    readonly name?: string
    readonly columns: readonly string[]
    readonly references: { readonly table: string; readonly columns: readonly string[] }
    readonly onDelete?: string
    readonly onUpdate?: string
    readonly deferrable?: { readonly initiallyDeferred: boolean }
  }>
}

/**
 * Named index as read from the catalog. Primary-key and
 * UNIQUE-constraint indexes are filtered out — they round-trip via
 * {@link IntrospectedConstraints} instead, and re-emitting them here
 * would create duplicates when diffed against the schema they came
 * from.
 */
export interface IntrospectedIndex {
  readonly name: string
  /** A plain key column is its name; anything with an option or an expression is an object. */
  readonly columns: readonly (string | IntrospectedIndexColumn)[]
  readonly include?: readonly string[]
  readonly unique: boolean
  readonly using?: string
  readonly with?: Readonly<Record<string, string | number | boolean>>
  readonly where?: string
  /** Why the schema cannot declare this index; the generator leaves it out with this reason. */
  readonly undeclarable?: string
}

export interface IntrospectedIndexColumn {
  readonly column?: string
  /** The expression text as the catalog prints it. */
  readonly expression?: string
  readonly direction?: "desc"
  /** Only when it differs from the default of the direction. */
  readonly nulls?: "first" | "last"
  /** Only when it is not the default operator class of the type. */
  readonly opclass?: string
  /** Only when it differs from the collation of the column. */
  readonly collate?: string
  /** MySQL: the length of a prefix key, `col(10)`. */
  readonly prefix?: number
}

export interface IntrospectedTable {
  readonly name: string
  readonly schema?: string
  readonly columns: readonly IntrospectedColumn[]
  readonly constraints?: IntrospectedConstraints
  readonly indexes?: readonly IntrospectedIndex[]
  /** SQLite: the table is `STRICT`. */
  readonly strict?: boolean
  /** SQLite: the table is `WITHOUT ROWID`. */
  readonly withoutRowid?: boolean
  /** SQLite: the table is an FTS5 table; `columns` lacks its `rowid`. */
  readonly fts5?: Fts5Options
  /** PostgreSQL: the key of a partitioned table. */
  readonly partitionBy?: PartitionBy
  /** Its partitions; one in another namespace than the table is `namespace.name`. */
  readonly partitions?: Readonly<Record<string, PartitionDef>>
}

export interface IntrospectedEnum {
  /** `schema.name` when the type lives outside the introspected schema. */
  readonly name: string
  readonly values: readonly string[]
}

export interface IntrospectedView {
  readonly name: string
  readonly schema?: string
  /** The SELECT as `pg_get_viewdef` prints it, without the trailing semicolon. */
  readonly definition: string
  readonly materialized?: boolean
  /** Of a materialized view. */
  readonly indexes?: readonly IntrospectedIndex[]
}

export interface IntrospectedFunctionArg {
  readonly name: string
  readonly type: string
  readonly mode?: "OUT" | "INOUT" | "VARIADIC"
  /** SQL text of the DEFAULT expression. */
  readonly default?: string
}

export interface IntrospectedFunction {
  readonly name: string
  readonly schema?: string
  readonly args: readonly IntrospectedFunctionArg[]
  readonly returns: string
  readonly language: "sql" | "plpgsql"
  /** `prosrc` verbatim. */
  readonly body: string
  readonly volatility?: "immutable" | "stable"
  readonly strict?: boolean
  readonly security?: "definer"
  readonly parallel?: "safe" | "restricted"
}

export interface IntrospectedTrigger {
  readonly name: string
  readonly table: string
  readonly schema?: string
  readonly timing: "BEFORE" | "AFTER" | "INSTEAD OF"
  readonly events: readonly ("INSERT" | "UPDATE" | "DELETE" | "TRUNCATE")[]
  readonly updateOf?: readonly string[]
  readonly forEach: "ROW" | "STATEMENT"
  /** SQL text of the WHEN condition, without the outer parentheses. */
  readonly when?: string
  /** Empty for a trigger with a `body`. */
  readonly functionName: string
  readonly functionSchema?: string
  readonly functionArgs?: readonly string[]
  /** The statements of a trigger of MySQL, MariaDB, SQLite or SQL Server, without `BEGIN … END`. */
  readonly body?: string
  readonly constraint?: { readonly initiallyDeferred: boolean }
}

export interface IntrospectedPolicy {
  readonly name: string
  readonly table: string
  readonly schema?: string
  readonly command: "ALL" | "SELECT" | "INSERT" | "UPDATE" | "DELETE"
  readonly permissive: boolean
  /** Empty means PUBLIC. */
  readonly roles: readonly string[]
  readonly using?: string
  readonly withCheck?: string
}

/** A sequence that no column owns. Numbers are strings: a bigint does not fit a double. */
export interface IntrospectedSequence {
  readonly name: string
  /** The namespace, when it is not the first one introspected. */
  readonly schema?: string
  readonly dataType: "smallint" | "integer" | "bigint"
  readonly start: string
  readonly increment: string
  readonly minValue: string
  readonly maxValue: string
  readonly cache: string
  readonly cycle: boolean
}

/** A role named by the caller of `introspect`. */
export interface IntrospectedRole {
  readonly name: string
  readonly login: boolean
  readonly superuser: boolean
  readonly createdb: boolean
  readonly createrole: boolean
  readonly inherit: boolean
  readonly replication: boolean
  readonly bypassrls: boolean
  /** `-1` is no limit. */
  readonly connectionLimit: number
}

/** The table privileges one introspected role holds on one introspected table. */
export interface IntrospectedGrant {
  readonly table: string
  /** The namespace, when it is not the first one introspected. */
  readonly schema?: string
  readonly role: string
  readonly privileges: readonly (
    | "SELECT"
    | "INSERT"
    | "UPDATE"
    | "DELETE"
    | "TRUNCATE"
    | "REFERENCES"
    | "TRIGGER"
  )[]
}

export interface IntrospectedSchema {
  readonly dialect: "pg" | "mysql" | "sqlite" | "mssql"
  readonly tables: readonly IntrospectedTable[]
  /**
   * PostgreSQL, when more than one namespace was introspected: the namespaces after the first.
   * A table in one of them carries it as `schema`; the generated code writes `"namespace.name"` keys.
   */
  readonly schemas?: readonly string[]
  readonly sequences?: readonly IntrospectedSequence[]
  /** PostgreSQL, for the roles the caller named. */
  readonly roles?: readonly IntrospectedRole[]
  /** PostgreSQL: the privileges of those roles on the introspected tables. */
  readonly grants?: readonly IntrospectedGrant[]
  /** PostgreSQL only; the other dialects leave the schema objects below out. */
  readonly enums?: readonly IntrospectedEnum[]
  /** In dependency order: a view comes after the views it selects from. */
  readonly views?: readonly IntrospectedView[]
  /** In dependency order: a function comes after the functions its body names. */
  readonly functions?: readonly IntrospectedFunction[]
  readonly triggers?: readonly IntrospectedTrigger[]
  /** Table name to `enable` or `force`, for tables with row level security on. */
  readonly rls?: Readonly<Record<string, "enable" | "force">>
  readonly policies?: readonly IntrospectedPolicy[]
  /** Things read with less certainty than the structure promises, e.g. an index kept as text. */
  readonly warnings?: readonly string[]
}
