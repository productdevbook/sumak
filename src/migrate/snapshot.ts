import type {
  CreateFunctionNode,
  CreatePolicyNode,
  CreateTriggerNode,
  CreateViewNode,
  Deferrable,
  ForeignKeyAction,
  FunctionArg,
  FunctionBodyNode,
} from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import type { Dialect, DialectLike } from "../dialect/types.ts"
import { InvalidConfigError, InvalidSchemaError } from "../errors.ts"
import { DDLPrinter } from "../printer/ddl.ts"
import { ColumnBuilder } from "../schema/column.ts"
import type { ColumnDef, IdentityOptions } from "../schema/column.ts"
import { isSchema, managedKinds, manageKinds } from "../schema/define-schema.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { plainPartition } from "../schema/partitions.ts"
import { grant, role } from "../schema/role.ts"
import type { Privilege, RoleOptions } from "../schema/role.ts"
import { sequence } from "../schema/sequence.ts"
import type { SequenceOptions } from "../schema/sequence.ts"
import {
  markNormalized,
  normalizeExcludeDef,
  normalizeKeyDef,
  normalizeUniqueDef,
  resolveCheckExpression,
} from "../schema/table.ts"
import type {
  CheckDef,
  ExcludeDef,
  Fts5Options,
  IndexColumn,
  IndexDef,
  NormalizedTable,
  PartitionBy,
  PartitionDef,
  TableConstraints,
} from "../schema/table.ts"
import { collationOn } from "../utils/collation.ts"
import { asNestedStatement } from "../utils/nested-statement.ts"
import { defaultNodeFromDef, normalizeSchema, splitSchema, withOwnTriggers } from "./diff.ts"
import type { SchemaDef } from "./diff.ts"
import { callNames, noteReferences, tableNames, viewDeps } from "./schema-objects.ts"
import type { RlsMode } from "./schema-policies.ts"

type Parts = ReturnType<typeof splitSchema>

interface SnapshotColumn {
  readonly name: string
  readonly type: string
  /** The type a `customType` column has on the dialect of the snapshot. */
  readonly dialectType?: string
  /** The collation the column has on the dialect of the snapshot. */
  readonly collation?: string
  readonly onUpdateNow?: true
  readonly notNull?: true
  readonly default?: string
  readonly primaryKey?: true
  readonly unique?: true
  readonly nullsNotDistinct?: true
  readonly uniqueDeferrable?: Deferrable
  readonly identity?: {
    readonly kind: "always" | "byDefault"
    readonly options: Readonly<Record<string, string | number | boolean>>
  }
  readonly generated?: { readonly sql: string; readonly stored?: boolean }
  readonly check?: string
  readonly checkName?: string
  readonly references?: {
    readonly table: string
    readonly column: string
    readonly onDelete?: ForeignKeyAction
    readonly onUpdate?: ForeignKeyAction
    readonly deferrable?: Deferrable
  }
  readonly comment?: string
  readonly enum?: string
  readonly oneOf?: readonly string[]
}

type SnapshotIndexColumn =
  | string
  | (Omit<Exclude<IndexColumn, string>, "expression"> & { readonly sql?: string })

interface SnapshotTable {
  /** A list, because the order of the columns is part of the table. */
  readonly columns: readonly SnapshotColumn[]
  readonly primaryKey?: { readonly name?: string; readonly columns: readonly string[] }
  readonly uniques?: readonly {
    readonly name?: string
    readonly columns: readonly string[]
    readonly nullsNotDistinct?: boolean
    readonly deferrable?: Deferrable
  }[]
  readonly checks?: readonly { readonly name?: string; readonly sql: string }[]
  readonly foreignKeys?: TableConstraints["foreignKeys"]
  readonly excludes?: readonly {
    readonly name?: string
    readonly method?: string
    readonly elements: readonly {
      readonly column?: string
      readonly sql?: string
      readonly operator: string
    }[]
    readonly where?: string
  }[]
  readonly indexes?: readonly SnapshotIndex[]
  readonly comment?: string
  readonly strict?: true
  readonly withoutRowid?: true
  readonly partitionBy?: PartitionBy
  readonly partitions?: Readonly<Record<string, PartitionDef>>
  readonly fts5?: Fts5Options
}

type SnapshotIndex = Omit<IndexDef, "columns" | "where"> & {
  readonly columns: readonly SnapshotIndexColumn[]
  readonly where?: string
}

type SnapshotView = Omit<
  Partial<CreateViewNode>,
  "type" | "asSelect" | "asRaw" | "materialized" | "indexes"
> & {
  readonly indexes?: readonly SnapshotIndex[]
  readonly sql: string
  readonly materialized: boolean
  /** The tables and views the query reads. */
  readonly dependsOn: readonly string[]
  /** The functions the query calls. */
  readonly calls?: readonly string[]
}

type SnapshotFunction = Omit<CreateFunctionNode, "type" | "args" | "body" | "orReplace"> & {
  readonly args: readonly (Omit<FunctionArg, "defaultValue"> & { readonly default?: string })[]
  readonly body: string
  readonly calls?: readonly string[]
}

type SnapshotTrigger = Omit<
  CreateTriggerNode,
  "type" | "when" | "functionArgs" | "body" | "orReplace"
> & {
  readonly when?: string
  readonly functionArgs?: readonly string[]
  /** The statements for the dialect of the snapshot, by its name. */
  readonly body?: Readonly<Record<string, readonly string[]>>
}

type SnapshotPolicy = Omit<CreatePolicyNode, "type" | "using" | "withCheck"> & {
  readonly using?: string
  readonly withCheck?: string
  readonly calls?: readonly string[]
}

/** A schema as plain JSON, made by {@link serializeSchema}; `diffSchemas` takes it as `before`. */
export interface SchemaSnapshot {
  readonly tables: Readonly<Record<string, SnapshotTable>>
  readonly enums: Readonly<Record<string, readonly string[]>>
  readonly schemas: readonly string[]
  readonly sequences: Readonly<Record<string, SequenceOptions>>
  readonly views: Readonly<Record<string, SnapshotView>>
  readonly functions: readonly SnapshotFunction[]
  readonly triggers: readonly SnapshotTrigger[]
  readonly rls: Readonly<Record<string, RlsMode>>
  readonly policies: readonly SnapshotPolicy[]
  readonly roles: Readonly<Record<string, RoleOptions>>
  readonly grants: readonly {
    readonly privileges: readonly Privilege[]
    readonly table: string
    readonly role: string
  }[]
}

/** @internal A table record never holds an array, so two of them tell a snapshot from one. */
export function isSchemaSnapshot(value: unknown): value is SchemaSnapshot {
  if (value === null || typeof value !== "object" || isSchema(value)) return false
  const v = value as Partial<Record<keyof SchemaSnapshot, unknown>>
  return Array.isArray(v.functions) && Array.isArray(v.schemas) && typeof v.tables === "object"
}

/**
 * A schema as plain JSON: sorted keys, no functions, and every expression, view query and function
 * body as the SQL that `dialect` prints. Column names are those of the database. Two equal schemas
 * give the same text, so the result can be kept in a file and compared later: `diffSchemas` and
 * `planMigration` take it as `before`.
 *
 * ```ts
 * import { defineSchema, serial, text } from "sumak"
 * import { diffSchemas, serializeSchema } from "sumak/migrate"
 * import { pgDialect } from "sumak/pg"
 *
 * const first = defineSchema({ tables: { tags: { id: serial().primaryKey() } } })
 * const stored = JSON.stringify(serializeSchema(first, pgDialect()))
 *
 * const next = defineSchema({ tables: { tags: { id: serial().primaryKey(), label: text() } } })
 * diffSchemas(JSON.parse(stored), next, { dialect: pgDialect() }) // one ALTER TABLE step
 * ```
 *
 * A value bound with `sql\`…\`` in a check, a default or a policy throws: DDL has no parameters.
 */
export function serializeSchema(schema: AnySchema | SchemaDef, dialect: Dialect): SchemaSnapshot {
  const print = partPrinter(dialect)
  const parts = withOwnTriggers(splitSchema(schema), dialect)
  const names = new Set([...Object.keys(parts.tables), ...Object.keys(parts.views)])
  const viewsOf = viewDeps(parts.views)
  const reads = (node: unknown, own: string): string[] =>
    [...new Set([...tableNames(node), ...viewsOf.get(own)!])]
      .filter((n) => n !== own && names.has(n))
      .sort()
  const calls = (value: unknown): { calls?: string[] } => {
    const called = [...callNames(value)].sort()
    return called.length === 0 ? {} : { calls: called }
  }
  const optional = (node: ExpressionNode | undefined, where: string): string | undefined =>
    node === undefined ? undefined : print(node, where)

  return sorted({
    tables: Object.fromEntries(
      Object.entries(normalizeSchema(parts.tables)).map(([key, table]) => [
        key,
        serializeTable(key, table, dialect, print),
      ]),
    ),
    enums: parts.enums,
    schemas: parts.schemas,
    sequences: unbranded(parts.sequences),
    views: Object.fromEntries(
      Object.entries(parts.views).map(([key, node]) => {
        const { type: _type, asSelect, asRaw, materialized, name, indexes, ...rest } = node
        return [
          key,
          {
            ...rest,
            ...(name === key ? {} : { name }),
            sql: print(node, `view "${key}"`),
            materialized: materialized === true,
            indexes: indexes?.map((i) => serializeIndex(i, print, `view "${key}"`)),
            dependsOn: reads(asSelect ?? asRaw, key),
            ...calls(asSelect ?? asRaw),
          },
        ]
      }),
    ),
    functions: parts.functions.map((node) => {
      const { type: _type, orReplace: _orReplace, args, body, ...rest } = node
      const where = `function "${node.name}"`
      return {
        ...rest,
        args: args.map(({ defaultValue, ...arg }) => ({
          ...arg,
          default: optional(defaultValue, where),
        })),
        body: print(node, where),
        ...calls(body),
      }
    }),
    triggers: parts.triggers.map((node) => {
      const { type: _type, orReplace: _orReplace, when, functionArgs, body, ...rest } = node
      const where = `trigger "${node.name}"`
      return {
        ...rest,
        when: optional(when, where),
        functionArgs: functionArgs?.map((arg) => print(arg, where)),
        body: mapBody(body, (statement) => print(statement, where)),
      }
    }),
    rls: parts.rls,
    policies: parts.policies.map((node) => {
      const { type: _type, using, withCheck, ...rest } = node
      const where = `policy "${node.name}" on "${node.table}"`
      return {
        ...rest,
        using: optional(using, where),
        withCheck: optional(withCheck, where),
        ...calls([using, withCheck]),
      }
    }),
    roles: unbranded(parts.roles),
    grants: parts.grants.map(({ privileges, table, role: to }) => ({
      privileges,
      table,
      role: to,
    })),
  }) as unknown as SchemaSnapshot
}

/** JSON as it is written to a file: sorted keys, two spaces, a final newline. */
export function stableJson(value: unknown): string {
  return `${JSON.stringify(sorted(value), null, 2)}\n`
}

/**
 * Both sides of a diff whose `before` is a snapshot. The snapshot has SQL where `after` has AST
 * nodes, so `after` is printed, and a part with the same SQL is the same node on both sides: only a
 * change of the SQL is a change of the schema.
 *
 * @internal
 */
export function splitWithSnapshot(
  before: SchemaSnapshot,
  after: Parts,
  dialect: DialectLike | undefined,
): { before: Parts; after: Parts } {
  if (dialect === undefined || typeof dialect === "string" || !("createPrinter" in dialect)) {
    throw new InvalidConfigError(
      "diffSchemas() compares a snapshot by its SQL and needs the dialect it was made with, for example { dialect: pgDialect() }",
      "dialect",
    )
  }
  const shared = new SharedNodes(partPrinter(dialect as Dialect))
  return {
    after: shareParts(withOwnTriggers(after, dialect), shared),
    before: reviveSnapshot(before, shared),
  }
}

type Print = (part: ExpressionNode | CreateViewNode | CreateFunctionNode, where: string) => string

function partPrinter(dialect: Dialect): Print {
  const ddl = new DDLPrinter(
    dialect.name,
    (select) => asNestedStatement(() => dialect.createPrinter().print(select)),
    dialect,
  )
  return (part, where) => {
    const { sql, params } = ddl.fragment(part)
    if (params.length === 0) return sql
    throw new InvalidSchemaError(
      `${where} binds a value, and DDL has no parameters; write the value into the SQL text`,
    )
  }
}

function mapBody<A, B>(
  body: Readonly<Record<string, readonly A[] | undefined>> | undefined,
  map: (statement: A) => B,
): Record<string, B[]> | undefined {
  if (body === undefined) return undefined
  return Object.fromEntries(
    Object.entries(body).map(([dialect, statements]) => [dialect, (statements ?? []).map(map)]),
  )
}

const rawNode = (sql: string): ExpressionNode => ({ type: "raw", sql, params: [] })
const asExpression = (node: ExpressionNode): never => ({ node }) as never

type ViewQuery = Pick<CreateViewNode, "asSelect" | "asRaw">

/** The nodes of the `after` side by the SQL they print. */
class SharedNodes {
  readonly #print: Print
  readonly #expressions = new Map<string, ExpressionNode>()
  readonly #views = new Map<string, ViewQuery>()
  readonly #bodies = new Map<string, FunctionBodyNode>()

  constructor(print: Print) {
    this.#print = print
  }

  expression(node: ExpressionNode, where: string): ExpressionNode {
    return remember(this.#expressions, this.#print(node, where), node)
  }

  view(node: CreateViewNode): ViewQuery {
    const { asSelect, asRaw } = node
    const query = asSelect === undefined ? { asRaw } : { asSelect }
    return remember(this.#views, this.#print(node, `view "${node.name}"`), query)
  }

  body(node: CreateFunctionNode): FunctionBodyNode {
    return remember(this.#bodies, this.#print(node, `function "${node.name}"`), node.body)
  }

  find(kind: "expression", sql: string): ExpressionNode | undefined
  find(kind: "view", sql: string): ViewQuery | undefined
  find(kind: "body", sql: string): FunctionBodyNode | undefined
  find(kind: "expression" | "view" | "body", sql: string): unknown {
    const from = { expression: this.#expressions, view: this.#views, body: this.#bodies }[kind]
    return from.get(sql)
  }
}

function remember<T>(map: Map<string, T>, sql: string, value: T): T {
  const known = map.get(sql)
  if (known !== undefined) return known
  map.set(sql, value)
  return value
}

// ── The after side ──

function shareParts(parts: Parts, shared: SharedNodes): Parts {
  const tables = Object.fromEntries(
    Object.entries(normalizeSchema(parts.tables)).map(([key, table]) => [
      key,
      shareTable(key, table, (node, where) => shared.expression(node, where)),
    ]),
  )
  const share = <K extends string>(key: K, node: ExpressionNode | undefined, where: string) =>
    node === undefined ? {} : { [key]: shared.expression(node, where) }
  return {
    ...parts,
    tables: markNormalized(tables) as SchemaDef,
    views: Object.fromEntries(
      Object.entries(parts.views).map(([key, node]) => {
        const { asSelect: _select, asRaw: _raw, indexes, ...rest } = node
        const map: MapExpression = (part, where) => shared.expression(part, where)
        return [
          key,
          {
            ...rest,
            ...shared.view(node),
            ...(indexes === undefined
              ? {}
              : { indexes: indexes.map((i) => shareIndex(i, map, `view "${key}"`)) }),
          },
        ]
      }),
    ),
    functions: parts.functions.map((node) => ({
      ...node,
      args: node.args.map((arg) => ({
        ...arg,
        ...share("defaultValue", arg.defaultValue, `function "${node.name}"`),
      })),
      body: shared.body(node),
    })),
    triggers: parts.triggers.map((node) => {
      const where = `trigger "${node.name}"`
      return {
        ...node,
        ...share("when", node.when, where),
        ...(node.functionArgs === undefined
          ? {}
          : { functionArgs: node.functionArgs.map((arg) => shared.expression(arg, where)) }),
        ...(node.body === undefined
          ? {}
          : { body: mapBody(node.body, (statement) => shared.expression(statement, where)) }),
      }
    }),
    policies: parts.policies.map((node) => {
      const where = `policy "${node.name}" on "${node.table}"`
      return {
        ...node,
        ...share("using", node.using, where),
        ...share("withCheck", node.withCheck, where),
      }
    }),
  }
}

type MapExpression = (node: ExpressionNode, where: string) => ExpressionNode

const checkNode = (check: NonNullable<ColumnDef["check"]>): ExpressionNode =>
  check.node ?? { type: "raw", sql: check.sql, params: check.params ? [...check.params] : [] }

const conditionNode = (value: CheckDef["expression"]): ExpressionNode => {
  const { node, sql } = resolveCheckExpression(value)
  return node ?? rawNode(sql)
}

const expressionNode = (value: unknown): ExpressionNode => (value as { node: ExpressionNode }).node

function shareTable(key: string, table: NormalizedTable, map: MapExpression): NormalizedTable {
  const where = `table "${key}"`
  const columns: Record<string, ColumnBuilder<any, any, any>> = {}
  for (const [name, builder] of Object.entries(table.columns)) {
    const at = `column "${key}"."${name}"`
    const { defaultValue: _value, ...def } = builder._def
    const written = defaultNodeFromDef(builder._def)
    columns[name] = new ColumnBuilder(def.dataType, {
      ...def,
      ...(written === undefined ? {} : { defaultExpression: map(written, at) }),
      ...(def.check === undefined
        ? {}
        : { check: { ...def.check, node: map(checkNode(def.check), at) } }),
      ...(def.generated === undefined
        ? {}
        : { generated: { ...def.generated, expression: map(def.generated.expression, at) } }),
    })
  }
  const { constraints, indexes } = table
  return {
    ...table,
    columns,
    ...(constraints === undefined
      ? {}
      : {
          constraints: {
            ...constraints,
            ...(constraints.checks === undefined
              ? {}
              : {
                  checks: constraints.checks.map((c) => ({
                    ...c,
                    expression: asExpression(map(conditionNode(c.expression), where)),
                  })),
                }),
            ...(constraints.excludes === undefined
              ? {}
              : {
                  excludes: constraints.excludes.map((e) => ({
                    ...e,
                    elements: e.elements.map((el) =>
                      typeof el.expr === "string"
                        ? el
                        : { ...el, expr: asExpression(map(expressionNode(el.expr), where)) },
                    ),
                    ...(e.where === undefined
                      ? {}
                      : { where: asExpression(map(conditionNode(e.where), where)) }),
                  })),
                }),
          },
        }),
    ...(indexes === undefined
      ? {}
      : { indexes: indexes.map((index) => shareIndex(index, map, where)) }),
  }
}

function shareIndex(index: IndexDef, map: MapExpression, where: string): IndexDef {
  return {
    ...index,
    columns: index.columns.map((c) =>
      typeof c === "string" || c.expression === undefined
        ? c
        : { ...c, expression: asExpression(map(expressionNode(c.expression), where)) },
    ),
    ...(index.where === undefined
      ? {}
      : { where: asExpression(map(conditionNode(index.where), where)) }),
  }
}

// ── To JSON ──

function serializeTable(key: string, table: NormalizedTable, dialect: Dialect, print: Print) {
  const where = `table "${key}"`
  const { constraints, indexes } = table
  return {
    columns: Object.entries(table.columns).map(([name, builder]) =>
      serializeColumn(name, builder._def, dialect, (node) =>
        print(node, `column "${key}"."${name}"`),
      ),
    ),
    primaryKey:
      constraints?.primaryKey === undefined ? undefined : normalizeKeyDef(constraints.primaryKey),
    uniques: filled(constraints?.uniques?.map(normalizeUniqueDef)),
    checks: filled(
      constraints?.checks?.map((c) => ({
        name: c.name,
        sql: print(conditionNode(c.expression), where),
      })),
    ),
    foreignKeys: filled(constraints?.foreignKeys),
    excludes: filled(
      constraints?.excludes?.map((def) => {
        const { elements, where: condition, ...rest } = normalizeExcludeDef(def)
        return {
          ...rest,
          elements: elements.map((e) => ({
            operator: e.operator,
            ...(typeof e.expr === "string"
              ? { column: e.expr }
              : { sql: print(expressionNode(e.expr), where) }),
          })),
          where: condition === undefined ? undefined : print(conditionNode(condition), where),
        }
      }),
    ),
    indexes: filled(indexes?.map((index) => serializeIndex(index, print, where))),
    comment: table.comment,
    strict: table.strict || undefined,
    withoutRowid: table.withoutRowid || undefined,
    partitionBy: table.partitionBy,
    partitions:
      table.partitions === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(table.partitions).map(([name, def]) => [name, plainPartition(def)]),
          ),
    fts5: table.fts5,
  }
}

function serializeIndex(
  { columns, where: condition, ...rest }: IndexDef,
  print: Print,
  where: string,
) {
  return {
    ...rest,
    columns: columns.map((c) => {
      if (typeof c === "string") return c
      const { expression, ...options } = c
      return expression === undefined
        ? options
        : { ...options, sql: print(expressionNode(expression), where) }
    }),
    where: condition === undefined ? undefined : print(conditionNode(condition), where),
  }
}

const filled = <T>(list: readonly T[] | undefined): readonly T[] | undefined =>
  list === undefined || list.length === 0 ? undefined : list

function serializeColumn(
  name: string,
  def: ColumnDef,
  dialect: Dialect,
  print: (node: ExpressionNode) => string,
) {
  const written = defaultNodeFromDef(def)
  return {
    name,
    type: def.dataType,
    dialectType: def.dialectTypes?.[dialect.name],
    collation: collationOn(def.collation, dialect.name),
    onUpdateNow: def.onUpdateNow || undefined,
    notNull: def.isNotNull || undefined,
    default: written === undefined ? undefined : print(written),
    primaryKey: def.isPrimaryKey || undefined,
    unique: def.isUnique || undefined,
    nullsNotDistinct: def.uniqueNullsNotDistinct || undefined,
    uniqueDeferrable: def.uniqueDeferrable,
    identity:
      def.identity === undefined
        ? undefined
        : {
            kind: def.identity.kind,
            options: Object.fromEntries(
              Object.entries(def.identity.options).map(([k, v]) => [
                k,
                typeof v === "bigint" ? String(v) : v,
              ]),
            ),
          },
    generated:
      def.generated === undefined
        ? undefined
        : { sql: print(def.generated.expression), stored: def.generated.stored },
    check: def.check === undefined ? undefined : print(checkNode(def.check)),
    checkName: def.check?.name,
    references: def.references,
    comment: def.comment,
    enum: def.enumName,
    oneOf: def.oneOf,
  }
}

function unbranded(defs: Readonly<Record<string, object>>): Record<string, object> {
  return Object.fromEntries(
    Object.entries(defs).map(([key, def]) => {
      const { __brand: _brand, ...rest } = def as { __brand?: string }
      return [key, rest]
    }),
  )
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, sorted(v)]),
  )
}

// ── From JSON ──

/**
 * The schema a snapshot was made of, to plan towards. A snapshot does not say which kinds of
 * objects its schema managed, so `now`, the schema of today, adds the ones it declares.
 *
 * @internal
 */
export function schemaOfSnapshot(snapshot: SchemaSnapshot, now?: AnySchema | SchemaDef): AnySchema {
  const { tables, ...objects } = reviveSnapshot(snapshot)
  const schema = { __brand: "sumak.schema", tables, objects } as unknown as AnySchema
  if (isSchema(now)) {
    manageKinds(schema, new Set([...managedKinds(schema), ...managedKinds(now)]))
  }
  return schema
}

/** @internal */
export function reviveSnapshot(snapshot: SchemaSnapshot, shared?: SharedNodes): Parts {
  const expression = (
    sql: string,
    references?: { readonly calls?: readonly string[] },
  ): ExpressionNode => {
    const known = shared?.find("expression", sql)
    if (known !== undefined) return known
    const node = rawNode(sql)
    if (references?.calls !== undefined) noteReferences(node, references)
    return node
  }
  return {
    tables: markNormalized(
      Object.fromEntries(
        Object.entries(snapshot.tables).map(([key, table]) => [
          key,
          reviveTable(table, expression),
        ]),
      ),
    ) as SchemaDef,
    schemas: snapshot.schemas,
    sequences: Object.fromEntries(
      Object.entries(snapshot.sequences).map(([key, options]) => [key, sequence(options)]),
    ),
    roles: Object.fromEntries(
      Object.entries(snapshot.roles).map(([key, options]) => [key, role(options)]),
    ),
    grants: snapshot.grants.map((g) => grant(g.privileges, g.table).to(g.role)),
    enums: snapshot.enums,
    views: Object.fromEntries(
      Object.entries(snapshot.views).map(([key, view]) => {
        const { sql, materialized, dependsOn, calls, indexes, ...rest } = view
        return [
          key,
          {
            name: key,
            ...rest,
            type: "create_view",
            ...(materialized ? { materialized } : {}),
            ...(indexes === undefined
              ? {}
              : { indexes: indexes.map((index) => reviveIndex(index, expression)) }),
            ...(shared?.find("view", sql) ?? {
              asRaw: noteReferences(rawNode(sql), { tables: dependsOn, calls }),
            }),
          } as CreateViewNode,
        ]
      }),
    ),
    functions: snapshot.functions.map((fn) => {
      const { args, body, calls, ...rest } = fn
      return {
        ...rest,
        type: "create_function",
        args: args.map(({ default: written, ...arg }) => ({
          ...arg,
          ...(written === undefined ? {} : { defaultValue: expression(written) }),
        })),
        body:
          shared?.find("body", body) ??
          noteReferences<FunctionBodyNode>({ type: "raw_function_body", text: body }, { calls }),
      }
    }),
    triggers: snapshot.triggers.map(({ when, functionArgs, body, ...rest }) => ({
      ...rest,
      type: "create_trigger",
      ...(when === undefined ? {} : { when: expression(when) }),
      ...(functionArgs === undefined
        ? {}
        : { functionArgs: functionArgs.map((arg) => expression(arg)) }),
      ...(body === undefined ? {} : { body: mapBody(body, (sql) => expression(sql)) }),
    })),
    rls: snapshot.rls,
    policies: snapshot.policies.map(({ using, withCheck, calls, ...rest }) => ({
      ...rest,
      type: "create_policy",
      ...(using === undefined ? {} : { using: expression(using, { calls }) }),
      ...(withCheck === undefined ? {} : { withCheck: expression(withCheck, { calls }) }),
    })),
  }
}

function reviveTable(
  table: SnapshotTable,
  expression: (sql: string) => ExpressionNode,
): NormalizedTable {
  const { primaryKey, uniques, checks, foreignKeys, excludes, indexes } = table
  const condition = (sql: string): never => asExpression(expression(sql))
  const constraints: TableConstraints = {
    ...(primaryKey === undefined ? {} : { primaryKey }),
    ...(uniques === undefined ? {} : { uniques }),
    ...(checks === undefined
      ? {}
      : { checks: checks.map(({ sql, ...rest }) => ({ ...rest, expression: condition(sql) })) }),
    ...(foreignKeys === undefined ? {} : { foreignKeys }),
    ...(excludes === undefined
      ? {}
      : {
          excludes: excludes.map(({ elements, where, ...rest }): ExcludeDef => ({
            ...rest,
            elements: elements.map((e) => ({
              expr: e.column ?? condition(e.sql!),
              operator: e.operator,
            })),
            ...(where === undefined ? {} : { where: condition(where) }),
          })),
        }),
  }
  return {
    columns: Object.fromEntries(table.columns.map((c) => [c.name, reviveColumn(c, expression)])),
    ...(Object.keys(constraints).length === 0 ? {} : { constraints }),
    ...(indexes === undefined
      ? {}
      : { indexes: indexes.map((index) => reviveIndex(index, expression)) }),
    ...(table.comment === undefined ? {} : { comment: table.comment }),
    ...(table.strict ? { strict: true } : {}),
    ...(table.withoutRowid ? { withoutRowid: true } : {}),
    ...(table.partitionBy === undefined ? {} : { partitionBy: table.partitionBy }),
    ...(table.partitions === undefined ? {} : { partitions: table.partitions }),
    ...(table.fts5 === undefined ? {} : { fts5: table.fts5 }),
  }
}

function reviveIndex(
  { columns, where, ...rest }: SnapshotIndex,
  expression: (sql: string) => ExpressionNode,
): IndexDef {
  const condition = (sql: string): never => asExpression(expression(sql))
  return {
    ...rest,
    columns: columns.map((c): IndexColumn => {
      if (typeof c === "string") return c
      const { sql, ...options } = c
      return sql === undefined ? options : { ...options, expression: condition(sql) }
    }),
    ...(where === undefined ? {} : { where: condition(where) }),
  }
}

function reviveColumn(
  c: SnapshotColumn,
  expression: (sql: string) => ExpressionNode,
): ColumnBuilder<any, any, any> {
  // The type stands for every dialect: the diff asks only for that of the snapshot.
  const own = c.dialectType
  return new ColumnBuilder(c.type, {
    ...(own === undefined
      ? {}
      : { dialectTypes: { pg: own, mysql: own, sqlite: own, mssql: own } }),
    ...(c.collation === undefined ? {} : { collation: c.collation }),
    ...(c.onUpdateNow ? { onUpdateNow: true } : {}),
    isNotNull: c.notNull === true,
    hasDefault: c.default !== undefined || /serial$/i.test(c.type),
    ...(c.default === undefined ? {} : { defaultExpression: expression(c.default) }),
    isPrimaryKey: c.primaryKey === true,
    isUnique: c.unique === true,
    ...(c.nullsNotDistinct ? { uniqueNullsNotDistinct: true } : {}),
    ...(c.uniqueDeferrable === undefined ? {} : { uniqueDeferrable: c.uniqueDeferrable }),
    isGenerated: c.generated !== undefined,
    ...(c.identity === undefined
      ? {}
      : { identity: { kind: c.identity.kind, options: reviveIdentity(c.identity.options) } }),
    ...(c.generated === undefined
      ? {}
      : {
          generated: {
            expression: expression(c.generated.sql),
            ...(c.generated.stored === undefined ? {} : { stored: c.generated.stored }),
          },
        }),
    ...(c.check === undefined
      ? {}
      : {
          check: {
            ...(c.checkName === undefined ? {} : { name: c.checkName }),
            sql: c.check,
            node: expression(c.check),
          },
        }),
    ...(c.references === undefined ? {} : { references: { ...c.references } }),
    ...(c.comment === undefined ? {} : { comment: c.comment }),
    ...(c.enum === undefined ? {} : { enumName: c.enum }),
    ...(c.oneOf === undefined ? {} : { oneOf: c.oneOf }),
  })
}

function reviveIdentity(
  options: Readonly<Record<string, string | number | boolean>>,
): IdentityOptions {
  return Object.fromEntries(
    Object.entries(options).map(([k, v]) => [k, typeof v === "string" ? BigInt(v) : v]),
  )
}
