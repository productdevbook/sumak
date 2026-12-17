import type {
  CreateFunctionNode,
  CreatePolicyNode,
  CreateTriggerNode,
  CreateViewNode,
  FunctionArg,
} from "../ast/ddl-nodes.ts"
import { runInTransaction } from "../driver/transaction.ts"
import type { Driver } from "../driver/types.ts"
import { introspectPgObjects } from "../introspect/pg-objects.ts"
import type {
  IntrospectedFunction,
  IntrospectedPolicy,
  IntrospectedSchema,
  IntrospectedTrigger,
} from "../introspect/types.ts"
import type { ColumnBuilder } from "../schema/column.ts"
import { isSchema, managedKinds } from "../schema/define-schema.ts"
import type { SchemaKind } from "../schema/define-schema.ts"
import { normalizeKeyDef, normalizeUniqueDef } from "../schema/table.ts"
import type { IndexDef, NormalizedTable, TableConstraints } from "../schema/table.ts"
import type { Sumak } from "../sumak.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { diffSchemas, markLive, normalizeSchema, splitSchema } from "./diff.ts"
import type { SchemaLike } from "./diff.ts"
import { liveBuilder, mergedColumn, raw, same } from "./live-shared.ts"
import type { LiveColumn, Outcome } from "./live-shared.ts"
import type { LiveSchema } from "./live.ts"

type Objects = Required<
  Pick<IntrospectedSchema, "enums" | "views" | "functions" | "triggers" | "rls" | "policies">
>

interface LiveConstraint {
  name: string
  kind: "p" | "u" | "f" | "c" | "x"
  def: string
  columns: string[]
  refTable?: string
  refColumns: string[]
}

interface LiveIndex {
  name: string
  unique: boolean
  method: string
  tail: string
  predicate?: string
  columns: string[]
}

interface LiveTable {
  name: string
  columns: LiveColumn[]
  constraints: LiveConstraint[]
  indexes: LiveIndex[]
}

interface PgState {
  tables: Map<string, LiveTable>
  matviews: string[]
  objects: Objects
}

class RolledBack extends Error {}

const q = (name: string): string => quoteIdentifier(name, "pg")
const withoutSchema = <T extends { schema?: string }>(o: T): T => {
  const copy = { ...o }
  delete copy.schema
  return copy
}

const notExtensionOwned = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = 'pg_class'::regclass AND dep.objid = ${alias}.oid AND dep.deptype = 'e')`

async function readState(driver: Driver, ns: string): Promise<PgState> {
  const baseTables = `pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`
  const ownTables = `n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${notExtensionOwned("c")}`
  const [tableRows, columnRows, constraintRows, indexRows, matviewRows, objects] =
    await Promise.all([
      driver.query(
        `SELECT c.relname AS name FROM ${baseTables} WHERE ${ownTables} ORDER BY c.relname`,
        [ns],
      ),
      driver.query(
        `SELECT c.relname AS tbl, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
              a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS dflt
         FROM ${baseTables}
         JOIN pg_attribute a ON a.attrelid = c.oid
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE ${ownTables} AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY c.relname, a.attnum`,
        [ns],
      ),
      driver.query(
        `SELECT r.relname AS tbl, k.conname AS name, k.contype::text AS kind,
              pg_get_constraintdef(k.oid) AS def,
              ARRAY(SELECT a.attname::text
                      FROM unnest(k.conkey) WITH ORDINALITY u(num, ord)
                      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.num
                     ORDER BY u.ord) AS cols,
              fr.relname AS ref_table,
              ARRAY(SELECT a.attname::text
                      FROM unnest(k.confkey) WITH ORDINALITY u(num, ord)
                      JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num
                     ORDER BY u.ord) AS ref_cols
         FROM pg_constraint k
         JOIN pg_class r ON r.oid = k.conrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
         LEFT JOIN pg_class fr ON fr.oid = k.confrelid
        WHERE n.nspname = $1 AND k.contype IN ('p', 'u', 'f', 'c', 'x') AND k.conparentid = 0
        ORDER BY r.relname, k.conname`,
        [ns],
      ),
      driver.query(
        `SELECT t.relname AS tbl, i.relname AS name, ix.indisunique AS uniq, am.amname AS method,
              pg_get_indexdef(i.oid) AS def, pg_get_expr(ix.indpred, ix.indrelid) AS pred,
              ARRAY(SELECT pg_get_indexdef(i.oid, k, true)
                      FROM generate_series(1, ix.indnkeyatts::int) k ORDER BY k) AS cols
         FROM pg_index ix
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_am am ON am.oid = i.relam
        WHERE n.nspname = $1 AND t.relkind IN ('r', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_constraint k
                           WHERE k.conindid = i.oid AND k.conrelid = t.oid
                             AND k.contype IN ('p', 'u', 'x'))
        ORDER BY t.relname, i.relname`,
        [ns],
      ),
      driver.query(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'm' AND ${notExtensionOwned("c")} ORDER BY c.relname`,
        [ns],
      ),
      introspectPgObjects(driver, ns),
    ])

  const tables = new Map<string, LiveTable>()
  for (const r of tableRows as { name: string }[]) {
    tables.set(r.name, { name: r.name, columns: [], constraints: [], indexes: [] })
  }
  for (const r of columnRows as {
    tbl: string
    name: string
    type: string
    not_null: boolean
    dflt: string | null
  }[]) {
    tables.get(r.tbl)?.columns.push({
      name: r.name,
      type: r.type,
      notNull: r.not_null,
      ...(r.dflt === null ? {} : { default: r.dflt }),
    })
  }
  for (const r of constraintRows as {
    tbl: string
    name: string
    kind: LiveConstraint["kind"]
    def: string
    cols: string[]
    ref_table: string | null
    ref_cols: string[]
  }[]) {
    tables.get(r.tbl)?.constraints.push({
      name: r.name,
      kind: r.kind,
      def: r.def,
      columns: [...r.cols],
      ...(r.ref_table === null ? {} : { refTable: r.ref_table }),
      refColumns: [...r.ref_cols],
    })
  }
  for (const r of indexRows as {
    tbl: string
    name: string
    uniq: boolean
    method: string
    def: string
    pred: string | null
    cols: string[]
  }[]) {
    const at = r.def.indexOf(" USING ")
    tables.get(r.tbl)?.indexes.push({
      name: r.name,
      unique: r.uniq,
      method: r.method,
      tail: at === -1 ? r.def : r.def.slice(at),
      ...(r.pred === null ? {} : { predicate: r.pred }),
      columns: [...r.cols],
    })
  }
  return {
    tables,
    matviews: (matviewRows as { name: string }[]).map((r) => r.name),
    objects,
  }
}

const isEmpty = (s: PgState, managed: ReadonlySet<SchemaKind>): boolean =>
  s.tables.size === 0 &&
  (!managed.has("enums") || s.objects.enums.length === 0) &&
  (!managed.has("views") || (s.objects.views.length === 0 && s.matviews.length === 0)) &&
  (!managed.has("functions") || s.objects.functions.length === 0) &&
  (!managed.has("triggers") || s.objects.triggers.length === 0) &&
  (!managed.has("rls") || Object.keys(s.objects.rls).length === 0) &&
  (!managed.has("policies") || s.objects.policies.length === 0)

interface Entry {
  kind: LiveConstraint["kind"]
  def: object
  name: string
  userNamed: boolean
}

function nameConstraints(
  constraints: TableConstraints | undefined,
  nextId: () => string,
): { scratch: TableConstraints | undefined; entries: Entry[] } {
  if (!constraints) return { scratch: undefined, entries: [] }
  const entries: Entry[] = []
  const scratch: MutableConstraints = {}
  if (constraints.primaryKey !== undefined) {
    const k = normalizeKeyDef(constraints.primaryKey)
    const name = k.name ?? nextId()
    scratch.primaryKey = { name, columns: k.columns }
    entries.push({ kind: "p", def: constraints.primaryKey, name, userNamed: k.name !== undefined })
  }
  for (const u of constraints.uniques ?? []) {
    const k = normalizeUniqueDef(u)
    const name = k.name ?? nextId()
    ;(scratch.uniques ??= []).push({
      name,
      columns: k.columns,
      ...(k.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
    })
    entries.push({ kind: "u", def: u, name, userNamed: k.name !== undefined })
  }
  for (const c of constraints.checks ?? []) {
    const name = c.name ?? nextId()
    ;(scratch.checks ??= []).push({ ...c, name })
    entries.push({ kind: "c", def: c, name, userNamed: c.name !== undefined })
  }
  for (const f of constraints.foreignKeys ?? []) {
    const name = f.name ?? nextId()
    ;(scratch.foreignKeys ??= []).push({ ...f, name })
    entries.push({ kind: "f", def: f, name, userNamed: f.name !== undefined })
  }
  for (const x of constraints.excludes ?? []) {
    const name = x.name ?? nextId()
    ;(scratch.excludes ??= []).push({ ...x, name })
    entries.push({ kind: "x", def: x, name, userNamed: x.name !== undefined })
  }
  return { scratch: scratch as TableConstraints, entries }
}

interface MutableConstraints {
  primaryKey?: unknown
  uniques?: unknown[]
  checks?: unknown[]
  foreignKeys?: unknown[]
  excludes?: unknown[]
}

function liveConstraintDef(c: LiveConstraint): object {
  switch (c.kind) {
    case "p":
    case "u":
      return markLive({ name: c.name, columns: c.columns })
    case "f":
      return markLive({
        name: c.name,
        columns: c.columns,
        references: { table: c.refTable ?? "", columns: c.refColumns },
      })
    case "c":
      return markLive({ name: c.name, expression: c.def.replace(/^CHECK\s*/i, "") })
    case "x":
      return markLive({ name: c.name, elements: [] })
  }
}

function addLiveConstraint(into: MutableConstraints, c: LiveConstraint): void {
  const def = liveConstraintDef(c)
  switch (c.kind) {
    case "p":
      into.primaryKey = def
      break
    case "u":
      ;(into.uniques ??= []).push(def)
      break
    case "c":
      ;(into.checks ??= []).push(def)
      break
    case "f":
      ;(into.foreignKeys ??= []).push(def)
      break
    case "x":
      ;(into.excludes ??= []).push(def)
      break
  }
}

function addEntry(into: MutableConstraints, e: Entry): void {
  switch (e.kind) {
    case "p":
      into.primaryKey = e.def
      break
    case "u":
      ;(into.uniques ??= []).push(e.def)
      break
    case "c":
      ;(into.checks ??= []).push(e.def)
      break
    case "f":
      ;(into.foreignKeys ??= []).push(e.def)
      break
    case "x":
      ;(into.excludes ??= []).push(e.def)
      break
  }
}

const liveIndexDef = (i: LiveIndex): IndexDef =>
  markLive({
    name: i.name,
    columns: i.columns,
    ...(i.unique ? { unique: true } : {}),
    ...(i.method === "btree" ? {} : { using: i.method }),
    ...(i.predicate === undefined ? {} : { where: i.predicate }),
  })

function mergeTable(
  name: string,
  user: NormalizedTable,
  entries: Entry[],
  live: LiveTable,
  scratch: LiveTable | undefined,
  out: Outcome,
): NormalizedTable {
  const columns: Record<string, ColumnBuilder<any, any, any>> = {}
  for (const [cname, builder] of Object.entries(user.columns)) {
    const lc = live.columns.find((c) => c.name === cname)
    if (!lc) continue
    const sc = scratch?.columns.find((c) => c.name === cname)
    columns[cname] = sc ? mergedColumn(builder, lc, sc) : builder
  }
  for (const lc of live.columns) {
    if (Object.hasOwn(user.columns, lc.name)) continue
    columns[lc.name] = liveBuilder(lc)
    out.removals.push(`column ${name}.${lc.name}`)
  }

  const sCons = new Map((scratch?.constraints ?? []).map((c) => [c.name, c]))
  const tableLevel = new Set(entries.map((e) => e.name))
  const used = new Set<LiveConstraint>()
  const constraints: MutableConstraints = {}
  const pending: Entry[] = []
  for (const e of entries) {
    const sc = sCons.get(e.name)
    const hit = sc
      ? live.constraints.find(
          (l) =>
            !used.has(l) &&
            l.kind === sc.kind &&
            l.def === sc.def &&
            (!e.userNamed || l.name === e.name),
        )
      : undefined
    if (hit) {
      used.add(hit)
      addEntry(constraints, e)
    } else pending.push(e)
  }
  const columnLevel = [...sCons.values()].filter((c) => !tableLevel.has(c.name))
  for (const sc of columnLevel) {
    if (!live.constraints.some((l) => l.kind === sc.kind && l.def === sc.def)) {
      out.warnings.push(
        `${name}: column-level constraint ${sc.name} (${sc.def}) is missing from the live database; ` +
          "column-level constraints are only created with their column, declare it in the table constraints to migrate it",
      )
    }
  }
  for (const l of live.constraints) {
    if (used.has(l)) continue
    if (columnLevel.some((sc) => sc.kind === l.kind && sc.def === l.def)) continue
    addLiveConstraint(constraints, l)
    const at = pending.findIndex((e) => {
      if (e.userNamed) return e.name === l.name
      const sc = sCons.get(e.name)
      return (
        sc !== undefined &&
        sc.kind === l.kind &&
        (l.kind === "p" || l.kind === "c" || same(sc.columns, l.columns))
      )
    })
    if (at === -1) out.removals.push(`constraint ${l.name} on ${name}`)
    else pending.splice(at, 1)
  }

  const indexes: IndexDef[] = []
  for (const idx of user.indexes ?? []) {
    const li = live.indexes.find((i) => i.name === idx.name)
    if (!li) continue
    const si = scratch?.indexes.find((i) => i.name === idx.name)
    indexes.push(si && si.tail === li.tail && si.unique === li.unique ? idx : liveIndexDef(li))
  }
  for (const li of live.indexes) {
    if ((user.indexes ?? []).some((i) => i.name === li.name)) continue
    indexes.push(liveIndexDef(li))
    out.removals.push(`index ${li.name}`)
  }

  return {
    columns,
    ...(Object.keys(constraints).length > 0
      ? { constraints: constraints as TableConstraints }
      : {}),
    indexes,
    ...(user.comment === undefined ? {} : { comment: user.comment }),
  }
}

function removedTable(name: string, live: LiveTable, out: Outcome): NormalizedTable {
  out.removals.push(`table ${name}`)
  return {
    columns: Object.fromEntries(live.columns.map((c) => [c.name, liveBuilder(c)])),
    indexes: live.indexes.map(liveIndexDef),
  }
}

function liveArg(a: IntrospectedFunction["args"][number], type = a.type): FunctionArg {
  return {
    name: a.name,
    type,
    ...(a.mode === undefined ? {} : { mode: a.mode }),
    ...(a.default === undefined ? {} : { defaultValue: raw(a.default) }),
  }
}

function setFunctionFlags(node: CreateFunctionNode, l: IntrospectedFunction): void {
  delete node.immutable
  delete node.stable
  delete node.strict
  delete node.parallel
  delete node.security
  if (l.volatility === "immutable") node.immutable = true
  if (l.volatility === "stable") node.stable = true
  if (l.strict) node.strict = true
  if (l.security) node.security = l.security
  if (l.parallel) node.parallel = l.parallel
}

function liveFunctionNode(l: IntrospectedFunction): CreateFunctionNode {
  const node: CreateFunctionNode = {
    type: "create_function",
    name: l.name,
    args: l.args.map((a) => liveArg(a)),
    returns: l.returns,
    language: l.language,
    body: { type: "raw_function_body", text: l.body },
  }
  setFunctionFlags(node, l)
  return node
}

function mergedFunction(
  user: CreateFunctionNode,
  s: IntrospectedFunction,
  l: IntrospectedFunction,
): CreateFunctionNode {
  const node: CreateFunctionNode = { ...user }
  if (!same(s.args, l.args)) node.args = l.args.map((a, i) => liveArg(a, user.args[i]?.type))
  if (s.returns !== l.returns) node.returns = l.returns
  if (s.body !== l.body || s.language !== l.language) {
    node.body = { type: "raw_function_body", text: l.body }
    node.language = l.language
  }
  if (
    s.volatility !== l.volatility ||
    s.strict !== l.strict ||
    s.security !== l.security ||
    s.parallel !== l.parallel
  ) {
    setFunctionFlags(node, l)
  }
  return node
}

function liveTriggerNode(l: IntrospectedTrigger, base?: CreateTriggerNode): CreateTriggerNode {
  const node: CreateTriggerNode = base
    ? { ...base }
    : {
        type: "create_trigger",
        name: l.name,
        table: l.table,
        timing: l.timing,
        events: [...l.events],
        forEach: l.forEach,
        functionName: l.functionName,
      }
  node.timing = l.timing
  node.events = [...l.events]
  node.forEach = l.forEach
  node.functionName = l.functionName
  if (l.updateOf) node.updateOf = [...l.updateOf]
  else delete node.updateOf
  if (l.when !== undefined) node.when = raw(l.when)
  else delete node.when
  if (l.functionSchema !== undefined) node.functionSchema = l.functionSchema
  else delete node.functionSchema
  if (l.functionArgs) {
    node.functionArgs = l.functionArgs.map((value) => ({ type: "literal", value }))
  } else delete node.functionArgs
  if (l.constraint) {
    node.constraint = { deferrable: true, initiallyDeferred: l.constraint.initiallyDeferred }
  } else delete node.constraint
  return node
}

function livePolicyNode(l: IntrospectedPolicy, base?: CreatePolicyNode): CreatePolicyNode {
  const node: CreatePolicyNode = base
    ? { ...base }
    : { type: "create_policy", name: l.name, table: l.table }
  node.forCommand = l.command
  node.permissive = l.permissive
  node.restrictive = !l.permissive
  if (l.roles.length > 0) node.roles = [...l.roles]
  else delete node.roles
  if (l.using !== undefined) node.using = raw(l.using)
  else delete node.using
  if (l.withCheck !== undefined) node.withCheck = raw(l.withCheck)
  else delete node.withCheck
  return node
}

function liveViewNode(name: string, definition: string, base?: CreateViewNode): CreateViewNode {
  const node: CreateViewNode = { ...(base ?? { type: "create_view", name }) }
  delete node.asSelect
  node.asRaw = raw(definition)
  return node
}

const sameTypes = (a: IntrospectedFunction, b: IntrospectedFunction): boolean =>
  a.args.length === b.args.length && a.args.every((x, i) => x.type === b.args[i]!.type)

function mergeObjects(
  spec: ReturnType<typeof splitSchema>,
  managed: ReadonlySet<SchemaKind>,
  live: PgState,
  scratch: PgState,
  removedTables: ReadonlySet<string>,
  out: Outcome,
) {
  const enums: Record<string, readonly string[]> = {}
  if (managed.has("enums")) {
    for (const e of live.objects.enums) {
      enums[e.name] = e.values
      if (!(e.name in spec.enums)) out.removals.push(`enum ${e.name}`)
    }
  }

  const views: Record<string, CreateViewNode> = {}
  if (managed.has("views")) {
    for (const l of live.objects.views) {
      const user = spec.views[l.name]
      const s = scratch.objects.views.find((v) => v.name === l.name)
      if (user && s && s.definition === l.definition) views[l.name] = user
      else {
        views[l.name] = liveViewNode(l.name, l.definition, user)
        if (!user) out.removals.push(`view ${l.name}`)
      }
    }
    for (const name of live.matviews) {
      const user = spec.views[name]
      if (user?.materialized) views[name] = user
      else {
        views[name] = { ...liveViewNode(name, ""), materialized: true }
        if (!user) out.removals.push(`materialized view ${name}`)
      }
    }
    if (Object.values(spec.views).some((v) => v.materialized)) {
      out.warnings.push(
        "materialized views are only created when missing; their definition is not compared with the live database",
      )
    }
  }

  const functions: CreateFunctionNode[] = []
  if (managed.has("functions")) {
    const sFns = scratch.objects.functions.map(withoutSchema)
    const lFns = live.objects.functions.map(withoutSchema)
    const usedS = new Set<number>()
    const usedL = new Set<IntrospectedFunction>()
    for (const user of spec.functions) {
      const si = sFns.findIndex(
        (s, i) =>
          !usedS.has(i) &&
          s.name === user.name &&
          s.args.length === user.args.length &&
          s.args.every((a, k) => a.name === user.args[k]!.name),
      )
      if (si === -1) continue
      usedS.add(si)
      const s = sFns[si]!
      const l = lFns.find((f) => !usedL.has(f) && f.name === s.name && sameTypes(f, s))
      if (!l) continue
      usedL.add(l)
      functions.push(same(s, l) ? user : mergedFunction(user, s, l))
    }
    for (const l of lFns) {
      if (usedL.has(l)) continue
      functions.push(liveFunctionNode(l))
      if (!spec.functions.some((f) => f.name === l.name)) {
        out.removals.push(`function ${l.name}(${l.args.map((a) => a.type).join(", ")})`)
      }
    }
  }

  const triggers: CreateTriggerNode[] = []
  if (managed.has("triggers")) {
    const sTrg = scratch.objects.triggers.map(withoutSchema)
    for (const l of live.objects.triggers.map(withoutSchema)) {
      const user = spec.triggers.find((t) => t.name === l.name && t.table === l.table)
      const s = sTrg.find((t) => t.name === l.name && t.table === l.table)
      if (user && s && same(s, l)) triggers.push(user)
      else {
        triggers.push(liveTriggerNode(l, user))
        if (!user && !removedTables.has(l.table)) {
          out.removals.push(`trigger ${l.name} on ${l.table}`)
        }
      }
    }
  }

  const rls: Record<string, "enable" | "force"> = {}
  if (managed.has("rls")) {
    for (const [table, mode] of Object.entries(live.objects.rls)) {
      rls[table] = mode
      if (!(table in spec.rls) && !removedTables.has(table)) {
        out.removals.push(`row level security on ${table}`)
      }
    }
  }

  const policies: CreatePolicyNode[] = []
  if (managed.has("policies")) {
    const sPol = scratch.objects.policies.map(withoutSchema)
    for (const l of live.objects.policies.map(withoutSchema)) {
      const user = spec.policies.find((p) => p.name === l.name && p.table === l.table)
      const s = sPol.find((p) => p.name === l.name && p.table === l.table)
      if (user && s && same(s, l)) policies.push(user)
      else {
        policies.push(livePolicyNode(l, user))
        if (!user && !removedTables.has(l.table)) {
          out.removals.push(`policy ${l.name} on ${l.table}`)
        }
      }
    }
  }

  return { enums, views, functions, triggers, rls, policies }
}

function compose(
  spec: ReturnType<typeof splitSchema>,
  managed: ReadonlySet<SchemaKind>,
  live: PgState,
  scratch: PgState,
  entriesByTable: Map<string, Entry[]>,
): LiveSchema {
  const out: Outcome = { removals: [], warnings: [] }
  const desiredTables = normalizeSchema(spec.tables)
  const tables: Record<string, NormalizedTable> = {}
  const removed = new Set<string>()
  for (const [name, l] of live.tables) {
    const user = desiredTables[name]
    if (!user) {
      removed.add(name)
      tables[name] = removedTable(name, l, out)
    } else {
      tables[name] = mergeTable(
        name,
        user,
        entriesByTable.get(name) ?? [],
        l,
        scratch.tables.get(name),
        out,
      )
    }
  }
  const hasComments = Object.values(desiredTables).some(
    (t) =>
      t.comment !== undefined || Object.values(t.columns).some((c) => c._def.comment !== undefined),
  )
  if (hasComments) {
    out.warnings.push(
      "table and column comments are applied when a table is created and are not compared with the live database",
    )
  }
  const objects = mergeObjects(spec, managed, live, scratch, removed, out)
  return {
    before: { __brand: "sumak.schema", tables, ...objects } as unknown as SchemaLike,
    removals: out.removals,
    warnings: out.warnings,
  }
}

export async function readLivePg<DB>(
  db: Sumak<DB>,
  desired: SchemaLike,
  namespace: string,
): Promise<LiveSchema> {
  const driver = db.driverOrNull()
  if (!driver)
    throw new Error("readLiveSchema needs a driver — pass `driver` to `sumak({ … , driver })`")
  const spec = splitSchema(desired)
  const managed: ReadonlySet<SchemaKind> = isSchema(desired) ? managedKinds(desired) : new Set()
  const desiredTables = normalizeSchema(spec.tables)

  let counter = 0
  const nextId = (): string => `__sumak_${counter++}`
  const entriesByTable = new Map<string, Entry[]>()
  const scratchTables: Record<string, NormalizedTable> = {}
  for (const [name, t] of Object.entries(desiredTables)) {
    const { scratch, entries } = nameConstraints(t.constraints, nextId)
    entriesByTable.set(name, entries)
    scratchTables[name] = { ...t, ...(scratch ? { constraints: scratch } : {}) }
  }
  const scratchDesired = {
    ...spec,
    tables: scratchTables,
    __brand: "sumak.schema",
  } as unknown as SchemaLike

  let result: LiveSchema | undefined
  try {
    await runInTransaction(driver, "pg", async (tx) => {
      await tx.execute(`SET LOCAL search_path TO ${q(namespace)}`, [])
      const live = await readState(tx, namespace)
      if (isEmpty(live, managed)) {
        result = { before: {}, removals: [], warnings: [] }
        throw new RolledBack()
      }
      const scratchName = `sumak_scratch_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
      await tx.execute(`CREATE SCHEMA ${q(scratchName)}`, [])
      await tx.execute(`SET LOCAL search_path TO ${q(scratchName)}, ${q(namespace)}`, [])
      for (const node of diffSchemas({}, scratchDesired)) {
        const step = db.compileDDL(node)
        await tx.execute(step.sql, step.params)
      }
      const scratch = await readState(tx, scratchName)
      result = compose(spec, managed, live, scratch, entriesByTable)
      throw new RolledBack()
    })
  } catch (err) {
    if (!(err instanceof RolledBack)) throw err
  }
  return result!
}
