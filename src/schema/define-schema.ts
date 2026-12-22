import type {
  CreateFunctionNode,
  CreatePolicyNode,
  CreateTriggerNode,
  CreateViewNode,
} from "../ast/ddl-nodes.ts"
import type { ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import type { TypedFunction } from "../builder/ddl/function.ts"
import { InvalidArgumentError, InvalidSchemaError } from "../errors.ts"
import type { RlsMap, RlsMode } from "../migrate/schema-policies.ts"
import type { QueryContext } from "../query/context.ts"
import type { ExpressionLike, RowSource } from "../query/expression.ts"
import { SchemaRoot } from "../query/schema-root.ts"
import type { SQLDialect } from "../types.ts"
import { quote, echo } from "../utils/quote.ts"
import { checkCatalogs } from "./catalog.ts"
import { assertWriteDefaults } from "./column.ts"
import type { ColumnBuilder } from "./column.ts"
import { computedOf, keepComputed } from "./computed-map.ts"
import type { ComputedMap } from "./computed-map.ts"
import { buildNameMap, keepNameMap, nameMapOf } from "./name-map.ts"
import type { Casing } from "./name-map.ts"
import type { NamedEnum } from "./named-enum.ts"
import { functionKey, policyKey, triggerKey } from "./object-keys.ts"
import { partitionKey } from "./partitions.ts"
import { checkedRelations, keepRelations, relationHelpers, relationsOf } from "./relations.ts"
import type { CheckRelations, RelationHelpers, RelationsConfig } from "./relations.ts"
import { isGrantDef, isRoleDef } from "./role.ts"
import type { GrantDef, RoleDef } from "./role.ts"
import type { TablesConfig } from "./schema-types.ts"
import type { CheckReferences, DbOf } from "./schema-types.ts"
import { isSequenceDef, ownerOf } from "./sequence.ts"
import type { SequenceDef } from "./sequence.ts"
import { checkSqliteOptions, withEnumValues } from "./table-checks.ts"
import { joinTableKey, splitTableKey } from "./table-key.ts"
import { bindTables, isTableDefinition, markNormalized, normalizeTableEntry } from "./table.ts"
import type { IndexDef, NormalizedTable } from "./table.ts"
import { MaterializedView, RawView, typedPolicy, typedTrigger } from "./typed-ddl.ts"
import type { MaterializedOptions, TypedPolicy, TypedTrigger } from "./typed-ddl.ts"

export interface SchemaInput<
  T extends TablesConfig = TablesConfig,
  R extends Readonly<Record<string, RoleDef>> | undefined = undefined,
  Rel extends RelationsConfig = {},
> {
  tables: T & CheckReferences<T>
  /**
   * How the tables relate, for the relation form of `.with()`: the outer key is the source table,
   * the inner key the name of the relation. Metadata of the queries only: it creates no foreign
   * key and a migration does not see it.
   *
   * ```ts
   * import { defineSchema, integer, serial } from "sumak"
   *
   * defineSchema({
   *   tables: {
   *     users: { id: serial().primaryKey() },
   *     posts: { id: serial().primaryKey(), userId: integer().notNull() },
   *   },
   *   relations: ({ one, many }) => ({
   *     users: { posts: many("posts", { from: "id", to: "userId" }) },
   *     posts: { author: one("users", { from: "userId", to: "id" }) },
   *   }),
   * })
   * ```
   */
  relations?: (helpers: RelationHelpers<T>) => Rel & CheckRelations<T, Rel>
  /**
   * How a column key is spelled in the database: `"snake_case"` prints `createdAt` as
   * `created_at`; `.name()` on a column wins. Default: `"none"`, the key is the name.
   */
  casing?: Casing
  enums?: Readonly<Record<string, readonly string[]>> | readonly NamedEnum<string, any>[]
  /**
   * PostgreSQL and SQL Server namespaces besides the default one. A table key `"billing.invoices"`
   * needs `"billing"` here; `CREATE SCHEMA` is planned for each.
   */
  schemas?: readonly string[]
  /** PostgreSQL sequences, keyed by `"name"` or `"namespace.name"`; the key is the database name. */
  sequences?: Readonly<Record<string, SequenceDef>>
  /**
   * PostgreSQL roles, keyed by role name. Roles are global to the database cluster: the live
   * reader reads only these, and a role is dropped only in a plan between two schemas.
   */
  roles?: R
  /** Table privileges for the roles above: `grant("SELECT", "orders").to("app_user")`. */
  grants?: readonly GrantDef[]
  views?: Readonly<Record<string, CreateViewNode>>
  functions?: readonly (TypedFunction<any, any> | CreateFunctionNode)[]
  triggers?: readonly CreateTriggerNode[]
  rls?: Readonly<Record<string, RlsMode>>
  policies?: readonly CreatePolicyNode[]
}

/** The database objects besides the tables, in the form the migration reads. */
export interface SchemaObjects {
  readonly schemas: readonly string[]
  readonly sequences: Readonly<Record<string, SequenceDef>>
  readonly roles: Readonly<Record<string, RoleDef>>
  readonly grants: readonly GrantDef[]
  readonly enums: Readonly<Record<string, readonly string[]>>
  readonly views: Readonly<Record<string, CreateViewNode>>
  readonly functions: readonly CreateFunctionNode[]
  readonly triggers: readonly CreateTriggerNode[]
  readonly rls: RlsMap
  readonly policies: readonly CreatePolicyNode[]
}

type ViewEntry = RowSource<any> | MaterializedView<any> | RawView<any>

type ViewRows<NV> = {
  readonly [K in keyof NV]: NV[K] extends { readonly __row: infer R } ? R : never
}

type Readable<T extends TablesConfig, V, C> = DbOf<T> & V & C

export interface ViewContext<D, F> {
  /** Select from the tables and the views defined so far; a defined function is `db.fn.name(...)`. */
  readonly db: SchemaRoot<D, F, SQLDialect, never>
  /**
   * Marks a view as materialized (PostgreSQL). `withData: false` creates it empty. `indexes` are
   * created after the view, on its own columns; `REFRESH MATERIALIZED VIEW CONCURRENTLY` needs a
   * unique one. A migration adds, changes and drops the listed indexes without a rebuild of the
   * view. When the option is left out, a plan against a live database leaves the indexes of the view.
   *
   * ```ts
   * import { defineSchema, integer, serial } from "sumak"
   *
   * defineSchema({ tables: { posts: { id: serial().primaryKey(), userId: integer() } } }).views(
   *   ({ db, materialized }) => ({
   *     authors: materialized(db.selectFrom("posts").select("userId").distinct(), {
   *       indexes: [{ name: "authors_user", columns: ["userId"], unique: true }],
   *     }),
   *   }),
   * )
   * // CREATE UNIQUE INDEX "authors_user" ON "authors" ("userId")
   * ```
   */
  materialized<R>(
    query: RowSource<R> | RawView<R>,
    options?: MaterializedOptions<NoInfer<R>>,
  ): MaterializedView<R>
  /** A view written as `sql\`...\``, for a definition read from a database. Its rows are `R`; the text cannot say. */
  fromSql<R = Record<string, unknown>>(query: ExpressionLike<unknown>): RawView<R>
}

export interface FunctionContext<D, F> {
  readonly db: SchemaRoot<D, F, SQLDialect, never>
}

export interface TriggerContext<DB, FnKeys extends string> {
  createTrigger(name: string): TypedTrigger<DB, FnKeys>
}

export interface PolicyContext<DB, R = undefined> {
  createPolicy(name: string): TypedPolicy<DB, R>
}

export interface Schema<
  T extends TablesConfig = any,
  V = any,
  F = any,
  R = any,
  Rel = any,
  C = any,
> {
  readonly __brand: "sumak.schema"
  readonly tables: T
  /** The tables lowered to the form migrate, introspect and `sumak()` read. Computed once, by `defineSchema`. */
  readonly normalized: Readonly<Record<string, NormalizedTable>>
  readonly objects: SchemaObjects
  /** Type carriers: the tables, the view rows and the functions. */
  readonly __db: DbOf<T>
  readonly __views: V
  readonly __fns: F
  readonly __relations: Rel
  /** The fields of `withComputed()` by table. */
  readonly __computed: C

  /**
   * Views, written as queries on the tables and the views before them. A view's row type is the
   * row of its query. Views are read-only: they are not accepted by insert, update or delete.
   */
  views<NV extends Record<string, ViewEntry>>(
    define: (context: ViewContext<Readable<T, V, C>, F>) => NV,
  ): Schema<T, V & ViewRows<NV>, F, R, Rel, C>

  /** Functions, keyed by the name they are called by: `db.fn.<key>(args)`. */
  functions<NF extends Record<string, TypedFunction<any, any>>>(
    define: (context: FunctionContext<Readable<T, V, C>, F>) => NF,
  ): Schema<T, V, F & NF, R, Rel, C>

  /**
   * Triggers on the tables: on PostgreSQL with `.executeFunction(key)`, on MySQL, MariaDB, SQLite
   * and SQL Server with the statements of `.body({ … })`. One trigger can have both.
   */
  triggers(
    define: (context: TriggerContext<DbOf<T>, keyof F & string>) => readonly CreateTriggerNode[],
  ): Schema<T, V, F, R, Rel, C>

  rls(modes: Partial<Record<keyof T & string, RlsMode>>): Schema<T, V, F, R, Rel, C>

  policies(
    define: (context: PolicyContext<DbOf<T>, R>) => readonly CreatePolicyNode[],
  ): Schema<T, V, F, R, Rel, C>
}

export type AnySchema = Schema<any, any, any, any, any, any>

export type SchemaKind =
  | "schemas"
  | "sequences"
  | "roles"
  | "grants"
  | "enums"
  | "views"
  | "functions"
  | "triggers"
  | "rls"
  | "policies"

const SCHEMA_KINDS: readonly SchemaKind[] = [
  "schemas",
  "sequences",
  "roles",
  "grants",
  "enums",
  "views",
  "functions",
  "triggers",
  "rls",
  "policies",
]

const declaredKinds = new WeakMap<object, ReadonlySet<SchemaKind>>()
const keyedFunctions = new WeakMap<object, Readonly<Record<string, CreateFunctionNode>>>()

/**
 * The object kinds a schema manages. A kind is managed when `defineSchema` was given its key, or
 * its method was called, even with an empty list: `views: []` says "no views" while leaving it out
 * says "views are not mine". A migration drops live objects only of managed kinds.
 */
export function managedKinds(schema: AnySchema): ReadonlySet<SchemaKind> {
  const declared = declaredKinds.get(schema)
  if (declared) return declared
  return new Set(
    SCHEMA_KINDS.filter((k) => {
      const v = schema.objects[k] as readonly unknown[] | Record<string, unknown>
      return Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0
    }),
  )
}

/** Say which kinds a schema value manages that `defineSchema` did not make. */
export function manageKinds(schema: AnySchema, kinds: ReadonlySet<SchemaKind>): void {
  declaredKinds.set(schema, kinds)
}

/** The functions of a schema by the key they were defined under. */
export function functionKeys(schema: AnySchema): Readonly<Record<string, CreateFunctionNode>> {
  return keyedFunctions.get(schema) ?? {}
}

const INPUT_KEYS: ReadonlySet<string> = new Set([
  "tables",
  "casing",
  "enums",
  "schemas",
  "sequences",
  "roles",
  "grants",
  "views",
  "functions",
  "triggers",
  "rls",
  "policies",
  "relations",
])

interface State {
  readonly casing: Casing
  readonly tables: TablesConfig
  readonly normalized: Readonly<Record<string, NormalizedTable>>
  readonly objects: SchemaObjects
  readonly kinds: ReadonlySet<SchemaKind>
  readonly fnKeys: Readonly<Record<string, CreateFunctionNode>>
  readonly relations: RelationsConfig
  readonly computed?: ComputedMap | undefined
}

const detachedContext = (schema: AnySchema): QueryContext => ({
  schema,
  get dialect(): never {
    throw new InvalidSchemaError(
      "a view is a query to define, not to run: call .build(), not .toSQL() or .many()",
    )
  },
  compile() {
    throw new InvalidSchemaError(
      "a view is a query to define, not to run: call .build(), not .toSQL() or .many()",
    )
  },
})

/** A view is DDL: a value in it is written into the statement, because DDL carries no parameters. */
class InlineValues extends ASTWalker {
  readonly #view: string

  constructor(view: string) {
    super()
    this.#view = view
  }

  override visitExpression(expr: ExpressionNode): ExpressionNode {
    if (expr.type === "param") {
      const v = expr.value
      if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        return Object.freeze({ type: "literal", value: v })
      }
      throw new InvalidSchemaError(
        `defineSchema: view "${this.#view}" binds a ${typeof v} value; a view can hold a string, number, boolean or null — write other values with sql\`...\``,
      )
    }
    if (expr.type === "raw" && expr.params.length > 0) {
      throw new InvalidSchemaError(
        `defineSchema: view "${this.#view}" has a sql\`...\` with interpolated values; a view body carries no parameters — write the values into the text`,
      )
    }
    return super.visitExpression(expr)
  }
}

function viewNode(name: string, entry: ViewEntry): CreateViewNode {
  if (entry instanceof RawView) {
    return Object.freeze({ type: "create_view", name, asRaw: entry.node })
  }
  const materialized = entry instanceof MaterializedView
  const query: RowSource<unknown> | RawView<unknown> = materialized ? entry.query : entry
  if (materialized && query instanceof RawView) {
    return materializedNode(name, entry, { asRaw: query.node })
  }
  if (typeof (query as { build?: unknown }).build !== "function") {
    throw new InvalidSchemaError(
      `defineSchema: view "${name}" must be a query (db.selectFrom(...)...) or materialized(query)`,
    )
  }
  const select: SelectNode = new InlineValues(name).visitSelect(
    (query as RowSource<unknown>).build(),
  )
  return materialized
    ? materializedNode(name, entry, { asSelect: select })
    : Object.freeze({ type: "create_view", name, asSelect: select })
}

function materializedNode(
  name: string,
  { withData, indexes }: MaterializedView<any>,
  query: Pick<CreateViewNode, "asSelect" | "asRaw">,
): CreateViewNode {
  return Object.freeze({
    type: "create_view",
    name,
    ...query,
    materialized: true,
    ...(withData ? {} : { withData }),
    ...(indexes === undefined ? {} : { indexes }),
  })
}

function enumsOf(input: SchemaInput<any>["enums"]): Record<string, readonly string[]> {
  const enums: Record<string, readonly string[]> = {}
  const entries: [string, readonly string[]][] = Array.isArray(input)
    ? (input as readonly NamedEnum<string, any>[]).map((e) => [e.name, e.values])
    : Object.entries(input ?? {})
  for (const [name, values] of entries) {
    if (name in enums) {
      throw new InvalidSchemaError(`defineSchema: enum "${name}" is listed twice`)
    }
    if (new Set(values).size !== values.length) {
      throw new InvalidSchemaError(`defineSchema: enum "${name}" has duplicate values`)
    }
    enums[name] = Object.freeze([...values])
  }
  return enums
}

function assertTarget(
  tables: Readonly<Record<string, NormalizedTable>>,
  where: string,
  table: string,
  columns: readonly string[],
): void {
  const target = tables[table]
  if (!target) {
    throw new InvalidSchemaError(
      `defineSchema: ${where} references table "${table}", which is not in tables`,
    )
  }
  if (target.catalog !== undefined) {
    throw new InvalidSchemaError(
      `defineSchema: ${where} references table "${table}", which is in another database (catalog "${target.catalog}"); a foreign key cannot cross databases`,
    )
  }
  for (const column of columns) {
    if (!(column in target.columns)) {
      throw new InvalidSchemaError(
        `defineSchema: ${where} references column "${table}.${column}", which does not exist`,
      )
    }
  }
}

function checkTables(
  tables: Readonly<Record<string, NormalizedTable>>,
  enums: Readonly<Record<string, readonly string[]>>,
): void {
  for (const [tableName, table] of Object.entries(tables)) {
    for (const [colName, col] of Object.entries(
      table.columns as Record<string, ColumnBuilder<any, any, any>>,
    )) {
      const enumName = col._def.enumName
      if (enumName !== undefined && !(enumName in enums)) {
        throw new InvalidSchemaError(
          `defineSchema: column "${tableName}.${colName}" uses enum "${enumName}" which is not listed in enums`,
        )
      }
      assertWriteDefaults(col._def, `defineSchema: column "${tableName}.${colName}"`)
      const ref = col._def.references
      if (ref) assertTarget(tables, `column "${tableName}.${colName}"`, ref.table, [ref.column])
    }
    if (table.constraints !== undefined || table.indexes !== undefined) {
      checkTableKeys(tableName, table, tables)
    }
  }
}

function checkTableKeys(
  tableName: string,
  { columns: known, constraints, indexes }: NormalizedTable,
  tables: Readonly<Record<string, NormalizedTable>>,
): void {
  const own = (where: string, columns: readonly string[]): void => {
    for (const column of columns) {
      if (!(column in known)) {
        throw new InvalidSchemaError(
          `defineSchema: ${where} names column "${column}", which is not in "${tableName}"`,
        )
      }
    }
  }
  const keyColumns = (def: unknown): readonly string[] =>
    Array.isArray(def) ? def : ((def as { columns: readonly string[] }).columns ?? [])
  if (constraints?.primaryKey) {
    own(`the primary key of "${tableName}"`, keyColumns(constraints.primaryKey))
  }
  for (const unique of constraints?.uniques ?? []) {
    own(`a unique constraint of "${tableName}"`, keyColumns(unique))
  }
  for (const fk of constraints?.foreignKeys ?? []) {
    const where = `the foreign key ${fk.name ? `"${fk.name}" ` : ""}of "${tableName}"`
    own(where, fk.columns)
    assertTarget(tables, where, fk.references.table, fk.references.columns)
  }
  for (const index of indexes ?? []) {
    const where = `index "${index.name}" of "${tableName}"`
    checkIndexEntries(where, index)
    own(
      where,
      index.columns.flatMap((c) =>
        typeof c === "string" ? [c] : c.column === undefined ? [] : [c.column],
      ),
    )
    if (index.include !== undefined) own(`the INCLUDE of ${where}`, index.include)
  }
}

function checkIndexEntries(where: string, index: IndexDef): void {
  for (const c of index.columns) {
    if (typeof c !== "string" && (c.column === undefined) === (c.expression === undefined)) {
      throw new InvalidSchemaError(
        `defineSchema: an entry of ${where} needs exactly one of column and expression`,
      )
    }
  }
}

function checkViewIndexes(name: string, { indexes, materialized }: CreateViewNode): void {
  if (indexes === undefined) return
  if (!materialized) {
    throw new InvalidSchemaError(
      `defineSchema: view "${name}" has indexes, which only a materialized view can have`,
    )
  }
  const names = new Set<string>()
  for (const index of indexes) {
    const where = `index "${index.name}" of "${name}"`
    if (names.has(index.name))
      throw new InvalidSchemaError(`defineSchema: ${where} is listed twice`)
    names.add(index.name)
    checkIndexEntries(where, index)
  }
}

function withView(state: State, name: string, node: CreateViewNode, typed: boolean): State {
  checkViewIndexes(name, node)
  if (typed && name in state.normalized) {
    throw new InvalidSchemaError(`defineSchema: view "${name}" has the name of a table`)
  }
  if (name in state.objects.views) {
    throw new InvalidSchemaError(`defineSchema: view "${name}" is defined twice`)
  }
  return {
    ...state,
    objects: { ...state.objects, views: { ...state.objects.views, [name]: node } },
  }
}

/** Whether a table key or a partition needs a look: a plain name in the default namespace does not. */
function isNamespaced([key, { partitions }]: [string, NormalizedTable]): boolean {
  return key === "" || key.includes(".") || partitions !== undefined
}

function checkNamespaces(
  schemas: readonly string[],
  tables: Readonly<Record<string, NormalizedTable>>,
  sequences: Readonly<Record<string, SequenceDef>>,
): void {
  if (!Array.isArray(schemas)) {
    throw new InvalidSchemaError("defineSchema: schemas must be an array of namespace names")
  }
  const listed = new Set<string>()
  for (const name of schemas) {
    if (typeof name !== "string" || name === "" || name.includes(".") || name.includes("\0")) {
      throw new InvalidSchemaError(
        `defineSchema: schemas holds ${echo(name)}; a namespace is a non-empty name without a dot`,
      )
    }
    if (listed.has(name))
      throw new InvalidSchemaError(`defineSchema: schema "${name}" is listed twice`)
    listed.add(name)
  }
  const qualified = (what: string, key: string, foreign = false): void => {
    if (key === "" || key.startsWith(".") || key.endsWith(".")) {
      throw new InvalidSchemaError(`defineSchema: ${what} key "${key}" has an empty part`)
    }
    if (key.split(".").length > 2) {
      throw new InvalidSchemaError(
        `defineSchema: ${what} key "${key}" has more than one dot; a key is "name" or "namespace.name"`,
      )
    }
    const { schema } = splitTableKey(key)
    if (schema !== undefined && !foreign && !listed.has(schema)) {
      throw new InvalidSchemaError(
        `defineSchema: ${what} "${key}" is in namespace "${schema}", which is not listed in schemas`,
      )
    }
  }
  for (const [key, table] of Object.entries(tables)) {
    qualified("table", key, table.catalog !== undefined)
    for (const name of Object.keys(table.partitions ?? {})) {
      qualified("partition", partitionKey(key, name), table.catalog !== undefined)
    }
  }
  for (const [key, def] of Object.entries(sequences)) {
    qualified("sequence", key)
    if (!isSequenceDef(def)) {
      throw new InvalidSchemaError(`defineSchema: sequence "${key}" must be a sequence(...) value`)
    }
    if (def.ownedBy === undefined) continue
    const owner = ownerOf(def.ownedBy)
    const table = tables[owner.table]
    if (table === undefined || !(owner.column in table.columns)) {
      throw new InvalidSchemaError(
        `defineSchema: sequence "${key}" is owned by "${def.ownedBy}", which is not a column of this schema`,
      )
    }
    if (splitTableKey(owner.table).schema !== splitTableKey(key).schema) {
      throw new InvalidSchemaError(
        `defineSchema: sequence "${key}" must be in the namespace of its owner table "${owner.table}"`,
      )
    }
  }
}

function checkRoles(
  roles: Readonly<Record<string, RoleDef>>,
  grants: readonly GrantDef[],
  tables: Readonly<Record<string, NormalizedTable>>,
): void {
  for (const [name, def] of Object.entries(roles)) {
    if (name === "" || name.includes("\0")) {
      throw new InvalidSchemaError(`defineSchema: role "${name}" needs a non-empty name`)
    }
    if (!isRoleDef(def)) {
      throw new InvalidSchemaError(`defineSchema: role "${name}" must be a role(...) value`)
    }
  }
  for (const g of grants) {
    if (!isGrantDef(g)) {
      throw new InvalidSchemaError(
        "defineSchema: grants must be grant(privileges, table).to(role) values",
      )
    }
    if (!(g.role in roles)) {
      throw new InvalidSchemaError(
        `defineSchema: grant on "${g.table}" is to role "${g.role}", which is not listed in roles`,
      )
    }
    const table = tables[g.table]
    if (table === undefined) {
      throw new InvalidSchemaError(
        `defineSchema: grant to "${g.role}" is on table "${g.table}", which is not in tables`,
      )
    }
    if (table.catalog !== undefined) {
      throw new InvalidSchemaError(
        `defineSchema: grant to "${g.role}" is on table "${g.table}", which is in another database (catalog "${table.catalog}")`,
      )
    }
  }
}

const POLICY_KEYWORDS: ReadonlySet<string> = new Set(["PUBLIC", "CURRENT_USER", "SESSION_USER"])

function withFunction(state: State, node: CreateFunctionNode, key?: string): State {
  if (node.type !== "create_function") {
    throw new InvalidSchemaError(
      "defineSchema: functions must be createFunction(...).build() results",
    )
  }
  const id = functionKey(node)
  if (state.objects.functions.some((f) => functionKey(f) === id)) {
    throw new InvalidSchemaError(`defineSchema: function "${id}" is defined twice`)
  }
  if (key !== undefined && key in state.fnKeys) {
    throw new InvalidSchemaError(`defineSchema: function key "${key}" is used twice`)
  }
  const frozen = Object.freeze({ ...node })
  return {
    ...state,
    objects: { ...state.objects, functions: [...state.objects.functions, frozen] },
    fnKeys: key === undefined ? state.fnKeys : { ...state.fnKeys, [key]: frozen },
  }
}

function withTrigger(state: State, node: CreateTriggerNode, onlyTables: boolean): State {
  if (node.type !== "create_trigger" || !node.table || (!node.functionName && !node.body)) {
    throw new InvalidSchemaError(
      "defineSchema: triggers must be createTrigger(...).on(table).executeFunction(name).build() results, or have .body({ ... }) in place of the function",
    )
  }
  if (onlyTables && !(joinTableKey(node.schema, node.table) in state.normalized)) {
    throw new InvalidSchemaError(
      `defineSchema: trigger "${node.name}" is on "${joinTableKey(node.schema, node.table)}", which is not a table of this schema`,
    )
  }
  const key = triggerKey(node)
  if (state.objects.triggers.some((t) => triggerKey(t) === key)) {
    throw new InvalidSchemaError(
      `defineSchema: trigger "${node.name}" on "${node.table}" is defined twice`,
    )
  }
  return {
    ...state,
    objects: {
      ...state.objects,
      triggers: [...state.objects.triggers, Object.freeze({ ...node })],
    },
  }
}

function withRls(state: State, table: string, mode: RlsMode, label: string): State {
  if (!(table in state.normalized)) {
    throw new InvalidSchemaError(`defineSchema: rls table "${table}" is not listed in ${label}`)
  }
  if (mode !== "enable" && mode !== "force") {
    throw new InvalidSchemaError(
      `defineSchema: rls mode for "${table}" must be "enable" or "force"`,
    )
  }
  return { ...state, objects: { ...state.objects, rls: { ...state.objects.rls, [table]: mode } } }
}

function withPolicy(state: State, node: CreatePolicyNode): State {
  if (node.type !== "create_policy" || !node.table || !node.name) {
    throw new InvalidSchemaError(
      "defineSchema: policies must be createPolicy(name).on(table)...build() results",
    )
  }
  const table = joinTableKey(node.schema, node.table)
  if (!(table in state.objects.rls)) {
    throw new InvalidSchemaError(
      `defineSchema: policy "${node.name}" is on "${table}" but rls is not enabled for it — add rls: { ${table}: "enable" } before the policies, or the policy has no effect`,
    )
  }
  if (state.kinds.has("roles")) {
    for (const role of node.roles ?? []) {
      if (!(role in state.objects.roles) && !POLICY_KEYWORDS.has(role.toUpperCase())) {
        throw new InvalidSchemaError(
          `defineSchema: policy "${node.name}" is to role "${role}", which is not listed in roles`,
        )
      }
    }
  }
  const key = policyKey(node)
  if (state.objects.policies.some((p) => policyKey(p) === key)) {
    throw new InvalidSchemaError(
      `defineSchema: policy "${node.name}" on "${node.table}" is defined twice`,
    )
  }
  return {
    ...state,
    objects: {
      ...state.objects,
      policies: [...state.objects.policies, Object.freeze({ ...node })],
    },
  }
}

class SchemaImpl {
  readonly __brand = "sumak.schema" as const
  readonly tables: TablesConfig
  readonly normalized: Readonly<Record<string, NormalizedTable>>
  readonly objects: SchemaObjects

  constructor(state: State) {
    this.tables = state.tables
    this.normalized = state.normalized
    this.objects = Object.freeze({
      schemas: Object.freeze(state.objects.schemas),
      sequences: Object.freeze(state.objects.sequences),
      roles: Object.freeze(state.objects.roles),
      grants: Object.freeze(state.objects.grants),
      enums: Object.freeze(state.objects.enums),
      views: Object.freeze(state.objects.views),
      functions: Object.freeze(state.objects.functions),
      triggers: Object.freeze(state.objects.triggers),
      rls: Object.freeze(state.objects.rls),
      policies: Object.freeze(state.objects.policies),
    })
    declaredKinds.set(this, state.kinds)
    keepNameMap(this, buildNameMap(state.normalized, state.casing, state.objects.views))
    keyedFunctions.set(this, Object.freeze(state.fnKeys))
    keepRelations(this, state.relations)
    keepComputed(this, state.computed)
    Object.freeze(this)
  }

  #state(): State {
    return {
      casing: nameMapOf(this).casing,
      tables: this.tables,
      normalized: this.normalized,
      objects: this.objects,
      kinds: declaredKinds.get(this)!,
      fnKeys: keyedFunctions.get(this)!,
      relations: relationsOf(this),
      computed: computedOf(this),
    }
  }

  static extend(schema: SchemaImpl, patch: Partial<State>): SchemaImpl {
    return new SchemaImpl({ ...schema.#state(), ...patch })
  }

  #root(): SchemaRoot<any, any, SQLDialect, never> {
    return new SchemaRoot<any, any, SQLDialect, never>(
      detachedContext(this as unknown as AnySchema),
      keyedFunctions.get(this),
    )
  }

  views(define: (context: ViewContext<any, any>) => Record<string, ViewEntry>): SchemaImpl {
    const entries = define({
      db: this.#root(),
      materialized: (query, options) => new MaterializedView(query, options),
      fromSql: (query) => {
        const node = (query as { node?: ExpressionNode }).node
        if (node?.type !== "raw") {
          throw new InvalidArgumentError("fromSql() takes a sql`...` template")
        }
        return new RawView(node)
      },
    })
    let state = this.#state()
    for (const [name, entry] of Object.entries(entries)) {
      state = withView(state, name, viewNode(name, entry), true)
    }
    return new SchemaImpl({ ...state, kinds: new Set([...state.kinds, "views"]) })
  }

  functions(
    define: (context: FunctionContext<any, any>) => Record<string, TypedFunction<any, any>>,
  ): SchemaImpl {
    const entries = define({ db: this.#root() })
    let state = this.#state()
    for (const [key, fn] of Object.entries(entries)) {
      state = withFunction(state, fn.node, key)
    }
    return new SchemaImpl({ ...state, kinds: new Set([...state.kinds, "functions"]) })
  }

  triggers(
    define: (context: TriggerContext<any, string>) => readonly CreateTriggerNode[],
  ): SchemaImpl {
    const fns = keyedFunctions.get(this)!
    const nodes = define({ createTrigger: (name) => typedTrigger<any, string>(name, fns) })
    let state = this.#state()
    for (const node of nodes) state = withTrigger(state, node, true)
    return new SchemaImpl({ ...state, kinds: new Set([...state.kinds, "triggers"]) })
  }

  rls(modes: Readonly<Record<string, RlsMode>>): SchemaImpl {
    let state = this.#state()
    for (const [table, mode] of Object.entries(modes)) {
      if (mode !== undefined) state = withRls(state, table, mode, "tables")
    }
    return new SchemaImpl({ ...state, kinds: new Set([...state.kinds, "rls"]) })
  }

  policies(define: (context: PolicyContext<any, any>) => readonly CreatePolicyNode[]): SchemaImpl {
    const nodes = define({ createPolicy: (name) => typedPolicy<any, any>(name) })
    let state = this.#state()
    for (const node of nodes) state = withPolicy(state, node)
    return new SchemaImpl({ ...state, kinds: new Set([...state.kinds, "policies"]) })
  }
}

/** The objects given to `defineSchema()` as nodes. */
function withObjects(
  tables: State,
  input: Pick<SchemaInput, "views" | "functions" | "triggers" | "rls" | "policies">,
): State {
  let state = tables
  for (const [name, node] of Object.entries(input.views ?? {})) {
    if (node.type !== "create_view" || (!node.asSelect && !node.asRaw)) {
      throw new InvalidSchemaError(
        `defineSchema: view "${name}" must be a create_view node with a SELECT — use ddl(db).createView("${name}").asSelect(select).build()`,
      )
    }
    if (node.name !== name) {
      throw new InvalidSchemaError(
        `defineSchema: view key "${name}" does not match its node name "${node.name}"`,
      )
    }
    state = withView(state, name, Object.freeze({ ...node }), false)
  }
  for (const entry of input.functions ?? []) {
    state = withFunction(state, "node" in entry ? entry.node : entry)
  }
  for (const node of input.triggers ?? []) state = withTrigger(state, node, false)
  for (const [table, mode] of Object.entries(input.rls ?? {})) {
    state = withRls(state, table, mode, "tables")
  }
  for (const node of input.policies ?? []) state = withPolicy(state, node)
  return state
}

/**
 * The one typed description of a database. Tables and enums go in the object; views, functions,
 * triggers, row level security and policies are chained on, each typed by what came before it.
 * `relations` names how the tables relate, for `.with()`.
 *
 * A single object literal cannot say the same: a view that reads an earlier view needs that view's
 * row type before it is written, and one literal gives every property the same moment.
 */
export function defineSchema<
  T extends TablesConfig,
  R extends Readonly<Record<string, RoleDef>> | undefined = undefined,
  Rel extends RelationsConfig = {},
>(input: SchemaInput<T, R, Rel>): Schema<T, {}, {}, R, Rel, {}> {
  for (const key of Object.keys(input)) {
    if (!INPUT_KEYS.has(key)) {
      throw new InvalidSchemaError(
        `defineSchema: unknown key ${quote(key)}; the keys are ${[...INPUT_KEYS].join(", ")}`,
      )
    }
  }
  const casing = input.casing ?? "none"
  if (casing !== "snake_case" && casing !== "none") {
    throw new InvalidSchemaError(`defineSchema: casing must be "snake_case" or "none"`)
  }
  for (const [key, entry] of Object.entries(input.tables as TablesConfig)) {
    if (isTableDefinition(entry) && entry.name !== key) {
      throw new InvalidSchemaError(
        `defineSchema: defineTable("${entry.name}") is stored under the key "${key}"; the key is the table's name`,
      )
    }
  }
  const enums = enumsOf(input.enums)
  const schemas = Object.freeze([...(input.schemas ?? [])])
  const sequences = Object.freeze({ ...input.sequences })
  const tables = input.tables as TablesConfig
  const normalized = markNormalized(
    bindTables(
      Object.fromEntries(
        Object.entries(tables).map(([name, entry]) => [
          name,
          input.enums
            ? withEnumValues(normalizeTableEntry(entry), enums)
            : normalizeTableEntry(entry),
        ]),
      ),
    ),
  )
  const lowered = Object.entries(normalized)
  for (const [name, table] of lowered) {
    if (table.withoutRowid || table.strict) checkSqliteOptions(name, table)
  }
  if (input.schemas || input.sequences || lowered.some(isNamespaced)) {
    checkNamespaces(schemas, normalized, sequences)
  }
  checkCatalogs(normalized)
  checkTables(normalized, enums)
  const roles = Object.freeze({ ...input.roles })
  const grants = Object.freeze([...(input.grants ?? [])])
  if (input.roles || input.grants) checkRoles(roles, grants, normalized)

  let state: State = {
    casing,
    tables,
    normalized,
    objects: {
      schemas,
      sequences,
      roles,
      grants,
      enums,
      views: {},
      functions: [],
      triggers: [],
      rls: {},
      policies: [],
    },
    kinds: new Set(SCHEMA_KINDS.filter((k) => input[k] !== undefined)),
    fnKeys: {},
    relations:
      input.relations === undefined
        ? Object.freeze({})
        : checkedRelations(input.relations(relationHelpers), normalized),
  }
  if (input.views || input.functions || input.triggers || input.rls || input.policies) {
    state = withObjects(state, input)
  }
  return new SchemaImpl(state) as unknown as Schema<T, {}, {}, R, Rel, {}>
}

/** The same schema with other computed fields. */
export function extendSchema(schema: AnySchema, patch: { computed: ComputedMap }): AnySchema {
  if (!(schema instanceof SchemaImpl)) {
    throw new InvalidSchemaError("withComputed() takes a defineSchema() value")
  }
  return SchemaImpl.extend(schema, patch) as unknown as AnySchema
}

export function isSchema(value: unknown): value is AnySchema {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as { __brand?: unknown }).__brand === "sumak.schema"
  )
}
