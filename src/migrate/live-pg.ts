import type {
  CreateFunctionNode,
  CreatePolicyNode,
  CreateTriggerNode,
  CreateViewNode,
  FunctionArg,
} from "../ast/ddl-nodes.ts"
import { tableRef } from "../ast/nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import { runInTransaction } from "../driver/transaction.ts"
import type { Driver } from "../driver/types.ts"
import { InvalidConfigError } from "../errors.ts"
import { matchingNamespaces } from "../introspect/pg-namespaces.ts"
import { introspectPgObjects } from "../introspect/pg-objects.ts"
import { partitionByOf, readPartitions } from "../introspect/pg-partitions.ts"
import { readGrantRows, readRoleRows } from "../introspect/pg-roles.ts"
import { sequenceRows } from "../introspect/pg-sequences.ts"
import type { SequenceRow } from "../introspect/pg-sequences.ts"
import type {
  IntrospectedEnum,
  IntrospectedFunction,
  IntrospectedPolicy,
  IntrospectedRole,
  IntrospectedSchema,
  IntrospectedTrigger,
  IntrospectedView,
} from "../introspect/types.ts"
import { isSchema, managedKinds } from "../schema/define-schema.ts"
import type { SchemaKind } from "../schema/define-schema.ts"
import { mapPartitionBy } from "../schema/partitions.ts"
import { sameRole } from "../schema/role.ts"
import type { GrantDef, RoleDef } from "../schema/role.ts"
import { sameSequence } from "../schema/sequence.ts"
import type { SequenceDef, SequenceType } from "../schema/sequence.ts"
import { splitTableKey } from "../schema/table-key.ts"
import type { NormalizedTable } from "../schema/table.ts"
import { compileGlobs } from "../utils/globs.ts"
import { quoteIdentifier, quoteTableRef } from "../utils/identifier.ts"
import type { MigrationDb } from "./db.ts"
import { diffSchemas, normalizeSchema, splitSchema } from "./diff.ts"
import type { DiffOptions, SchemaLike } from "./diff.ts"
import { HISTORY_TABLE } from "./history-table.ts"
import { raw, same } from "./live-shared.ts"
import type { Outcome } from "./live-shared.ts"
import { uncomparedView } from "./live-sql.ts"
import {
  ignoreExcludedReferences,
  mergeIndexes,
  mergeTable,
  nameConstraints,
  noteRenamed,
  removedTable,
} from "./live-tables.ts"
import type { Entry, LiveConstraint, LiveIndex, LiveTable } from "./live-tables.ts"
import type { LiveSchema } from "./live.ts"
import {
  renameObjects,
  renamingOf,
  restoreNames,
  shapeOfLive,
  shapeOfTables,
  undoRenames,
} from "./renames.ts"
import type { Names, Renaming } from "./renames.ts"
import { MigrationRequiresDriverError } from "./runner.ts"
import { enumsInUse, viewIndexes } from "./schema-objects.ts"
import { createRoleNode } from "./schema-roles.ts"

type Objects = {
  enums: IntrospectedEnum[]
  views: IntrospectedView[]
  functions: IntrospectedFunction[]
  triggers: IntrospectedTrigger[]
  rls: Record<string, "enable" | "force">
  policies: IntrospectedPolicy[]
}

interface PgState {
  tables: Map<string, LiveTable>
  matviews: LiveMatview[]
  objects: Objects
}

interface LiveMatview {
  name: string
  schema?: string
  definition: string
  indexes: (LiveIndex & { readonly statement: string })[]
}

export interface PgLiveOptions {
  readonly namespace: string
  readonly namespaces?: readonly string[]
  readonly schemas?: readonly string[]
  readonly excluded: (key: string) => boolean
  readonly recreateViews: boolean
  readonly renames: DiffOptions["renames"]
}

type Qualify = (namespace: string, name: string) => string

interface LiveSequence {
  readonly key: string
  readonly def: SequenceDef
  readonly owned: boolean
}

class RolledBack extends Error {}

const q = (name: string): string => quoteIdentifier(name, "pg")
const sameNs = (a: string | undefined, b: string | undefined): boolean => (a ?? "") === (b ?? "")
const nsKey = (schema: string | undefined, name: string): string =>
  schema === undefined ? name : `${schema}.${name}`

function absorb(into: PgState, from: PgState): void {
  for (const [key, table] of from.tables) into.tables.set(key, table)
  into.matviews.push(...from.matviews)
  into.objects.enums.push(...from.objects.enums)
  into.objects.views.push(...from.objects.views)
  into.objects.functions.push(...from.objects.functions)
  into.objects.triggers.push(...from.objects.triggers)
  into.objects.policies.push(...from.objects.policies)
  Object.assign(into.objects.rls, from.objects.rls)
}

const notExtensionOwned = (alias: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = 'pg_class'::regclass AND dep.objid = ${alias}.oid AND dep.deptype = 'e')`

async function readState(
  driver: Driver,
  ns: string,
  qualify: Qualify,
  home: string,
): Promise<PgState> {
  const baseTables = `pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace`
  const ownTables = `n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> '${HISTORY_TABLE}' AND ${notExtensionOwned("c")}`
  const [tableRows, columnRows, constraintRows, indexRows, matviewRows, objects] =
    await Promise.all([
      driver.query(
        `SELECT c.relname AS name, c.relkind = 'p' AS partitioned FROM ${baseTables} WHERE ${ownTables} ORDER BY c.relname`,
        [ns],
      ),
      driver.query(
        `SELECT c.relname AS tbl, a.attname AS name, format_type(a.atttypid, a.atttypmod) || repeat('[]', greatest(a.attndims - 1, 0)) AS type,
              a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS dflt,
              a.attidentity::text AS identity,
              (SELECT co.collname FROM pg_collation co WHERE co.oid = a.attcollation) AS collation,
              (SELECT co.collname FROM pg_collation co JOIN pg_type ty ON ty.typcollation = co.oid
                WHERE ty.oid = a.atttypid) AS default_collation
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
              fr.relname AS ref_table, fn.nspname AS ref_ns,
              ARRAY(SELECT a.attname::text
                      FROM unnest(k.confkey) WITH ORDINALITY u(num, ord)
                      JOIN pg_attribute a ON a.attrelid = k.confrelid AND a.attnum = u.num
                     ORDER BY u.ord) AS ref_cols
         FROM pg_constraint k
         JOIN pg_class r ON r.oid = k.conrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
         LEFT JOIN pg_class fr ON fr.oid = k.confrelid
         LEFT JOIN pg_namespace fn ON fn.oid = fr.relnamespace
        WHERE n.nspname = $1 AND k.contype IN ('p', 'u', 'f', 'c', 'x') AND k.conparentid = 0
          AND r.relname <> '${HISTORY_TABLE}'
        ORDER BY r.relname, k.conname`,
        [ns],
      ),
      driver.query(
        `SELECT t.relname AS tbl, i.relname AS name, ix.indisunique AS uniq, NOT ix.indisvalid AS invalid,
              am.amname AS method,
              pg_get_indexdef(i.oid) AS def, pg_get_expr(ix.indpred, ix.indrelid) AS pred,
              ARRAY(SELECT pg_get_indexdef(i.oid, k, true)
                      FROM generate_series(1, ix.indnkeyatts::int) k ORDER BY k) AS cols
         FROM pg_index ix
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_class t ON t.oid = ix.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         JOIN pg_am am ON am.oid = i.relam
        WHERE n.nspname = $1 AND t.relkind IN ('r', 'p', 'm') AND t.relname <> '${HISTORY_TABLE}'
          AND NOT EXISTS (SELECT 1 FROM pg_constraint k
                           WHERE k.conindid = i.oid AND k.conrelid = t.oid
                             AND k.contype IN ('p', 'u', 'x'))
        ORDER BY t.relname, i.relname`,
        [ns],
      ),
      driver.query(
        `SELECT c.relname AS name, pg_get_viewdef(c.oid) AS def
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'm' AND ${notExtensionOwned("c")} ORDER BY c.relname`,
        [ns],
      ),
      introspectPgObjects(driver, ns, home),
    ])

  const tables = new Map<string, LiveTable>()
  for (const r of tableRows as { name: string; partitioned: boolean }[]) {
    tables.set(qualify(ns, r.name), {
      name: r.name,
      columns: [],
      constraints: [],
      indexes: [],
      ...(r.partitioned ? { partitioned: true } : {}),
    })
  }
  if ((tableRows as { partitioned?: boolean }[]).some((r) => r.partitioned === true)) {
    const { keys, partitions } = await readPartitions(driver, ns)
    for (const key of keys) {
      const table = tables.get(qualify(ns, key.table))
      if (table === undefined) continue
      table.partitionKey = { definition: key.definition, by: partitionByOf(key) }
      table.partitions = new Map(
        partitions
          .filter((r) => r.table === key.table)
          .map((r) => [qualify(r.namespace, r.name), r.bound]),
      )
    }
  }
  for (const r of columnRows as {
    tbl: string
    name: string
    type: string
    not_null: boolean
    dflt: string | null
    identity: string | null
    collation: string | null
    default_collation: string | null
  }[]) {
    tables.get(qualify(ns, r.tbl))?.columns.push({
      name: r.name,
      type: r.type,
      notNull: r.not_null,
      ...(r.dflt === null ? {} : { default: r.dflt }),
      ...(r.identity === "a" ? { identity: "always" as const } : {}),
      ...(r.identity === "d" ? { identity: "byDefault" as const } : {}),
      ...(r.collation === null ? {} : { collation: r.collation }),
      ...(r.default_collation === null ? {} : { defaultCollation: r.default_collation }),
    })
  }
  for (const r of constraintRows as {
    tbl: string
    name: string
    kind: LiveConstraint["kind"]
    def: string
    cols: string[]
    ref_table: string | null
    ref_ns: string | null
    ref_cols: string[]
  }[]) {
    const checked = r.def.replace(/ NOT VALID$/, "")
    const deferral = r.kind === "c" ? null : / DEFERRABLE( INITIALLY DEFERRED)?$/.exec(checked)
    tables.get(qualify(ns, r.tbl))?.constraints.push({
      name: r.name,
      kind: r.kind,
      def: deferral === null ? checked : checked.slice(0, deferral.index),
      ...(checked === r.def ? {} : { notValid: true }),
      ...(deferral === null
        ? {}
        : { deferrable: { initiallyDeferred: deferral[1] !== undefined } }),
      columns: [...r.cols],
      ...(r.ref_table === null ? {} : { refTable: qualify(r.ref_ns ?? ns, r.ref_table) }),
      refColumns: [...r.ref_cols],
    })
  }
  const matviews: LiveMatview[] = (
    matviewRows as unknown as { name: string; def: string | null }[]
  ).map((r) => ({
    name: r.name,
    definition: r.def ?? "",
    indexes: [],
    ...(ns === home ? {} : { schema: ns }),
  }))
  for (const r of indexRows as {
    tbl: string
    name: string
    uniq: boolean
    invalid: boolean
    method: string
    def: string
    pred: string | null
    cols: string[]
  }[]) {
    const at = r.def.indexOf(" USING ")
    const index: LiveIndex = {
      name: r.name,
      unique: r.uniq,
      method: r.method,
      tail: at === -1 ? r.def : r.def.slice(at),
      ...(r.pred === null ? {} : { predicate: r.pred }),
      ...(r.invalid ? { invalid: true } : {}),
      columns: [...r.cols],
    }
    tables.get(qualify(ns, r.tbl))?.indexes.push(index)
    matviews.find((v) => v.name === r.tbl)?.indexes.push({ ...index, statement: r.def })
  }
  return {
    tables,
    matviews,
    objects: {
      enums: [...objects.enums],
      views: [...objects.views],
      functions: [...objects.functions],
      triggers: [...objects.triggers],
      rls: { ...objects.rls },
      policies: [...objects.policies],
    },
  }
}

type Texts = Map<string, string>

function pair(into: Texts, was: string | undefined, now: string | undefined): void {
  if (was !== undefined && now !== undefined && was !== now) into.set(was, now)
}

/** What PostgreSQL stores for one table, by the text it has under the other names. */
function tableTexts(old: LiveTable | undefined, next: LiveTable | undefined): Texts {
  const texts: Texts = new Map()
  if (old === undefined || next === undefined) return texts
  for (const [i, c] of old.columns.entries()) {
    pair(texts, c.type, next.columns[i]?.type)
    pair(texts, c.default, next.columns[i]?.default)
  }
  for (const c of old.constraints) {
    pair(texts, c.def, next.constraints.find((n) => n.name === c.name)?.def)
  }
  for (const i of old.indexes) {
    const index = next.indexes.find((n) => n.name === i.name)
    pair(texts, i.tail, index?.tail)
    pair(texts, i.predicate, index?.predicate)
  }
  pair(texts, old.partitionKey?.definition, next.partitionKey?.definition)
  return texts
}

function functionTexts(old: PgState, next: PgState): Texts {
  const texts: Texts = new Map()
  for (const [i, f] of old.objects.functions.entries()) {
    const now = next.objects.functions[i]
    if (now === undefined || now.name !== f.name || now.args.length !== f.args.length) continue
    pair(texts, f.returns, now.returns)
    for (const [k, a] of f.args.entries()) {
      pair(texts, a.type, now.args[k]!.type)
      pair(texts, a.default, now.args[k]!.default)
    }
  }
  return texts
}

/**
 * The live objects as they are after the renames, without making them: a table and a column get
 * their new names here, and a stored text is that of `next` where the same definition of the scratch
 * schema has it in `old`, under the names of the database. A text the scratch schema lacks belongs to
 * something that differs, and stays.
 */
function underNewNames(live: PgState, names: Names, old: PgState, next: PgState): PgState {
  const tables = new Map<string, LiveTable>()
  for (const [key, t] of live.tables) {
    const now = names.table(key)
    const texts = tableTexts(old.tables.get(key), next.tables.get(now))
    const text = (was: string): string => texts.get(was) ?? was
    const own = (column: string): string => names.column(key, column)
    tables.set(now, {
      ...t,
      name: splitTableKey(now).name,
      columns: t.columns.map((c) => ({
        ...c,
        name: own(c.name),
        type: text(c.type),
        ...(c.default === undefined ? {} : { default: text(c.default) }),
      })),
      constraints: t.constraints.map((c) => ({
        ...c,
        def: text(c.def),
        columns: c.columns.map(own),
        ...(c.refTable === undefined
          ? {}
          : {
              refTable: names.table(c.refTable),
              refColumns: c.refColumns.map((r) => names.column(c.refTable!, r)),
            }),
      })),
      indexes: t.indexes.map((i) => ({
        ...i,
        tail: text(i.tail),
        ...(i.predicate === undefined ? {} : { predicate: text(i.predicate) }),
        columns: i.columns.map(own),
      })),
      ...(t.partitionKey === undefined
        ? {}
        : {
            partitionKey: {
              definition: text(t.partitionKey.definition),
              by: mapPartitionBy(t.partitionKey.by, own),
            },
          }),
    })
  }

  type Owned = { readonly name: string; readonly table: string; readonly schema?: string }
  const keyOf = (o: Owned): string => nsKey(o.schema, o.table)
  const tableOf = (o: Owned): string => splitTableKey(names.table(keyOf(o))).name
  /** The texts of the trigger or policy of the scratch schema that `o` is after the renames. */
  const ownTexts = <O extends Owned>(
    o: O,
    [was, now]: readonly [readonly O[], readonly O[]],
    of: (o: O) => readonly (string | undefined)[],
  ): Texts => {
    const texts: Texts = new Map()
    const find = (list: readonly O[], table: string): O | undefined =>
      list.find((s) => s.name === o.name && s.table === table && sameNs(s.schema, o.schema))
    const before = find(was, o.table)
    const after = find(now, tableOf(o))
    if (before === undefined || after === undefined) return texts
    const values = of(after)
    for (const [i, value] of of(before).entries()) pair(texts, value, values[i])
    return texts
  }
  const calls = functionTexts(old, next)
  const call = (was: string): string => calls.get(was) ?? was
  const { objects } = live
  return {
    tables,
    matviews: live.matviews,
    objects: {
      enums: objects.enums,
      views: objects.views.map((v) => {
        const same = (o: IntrospectedView): boolean =>
          o.name === v.name && sameNs(o.schema, v.schema)
        const now = next.objects.views.find(same)
        return now !== undefined && old.objects.views.find(same)?.definition === v.definition
          ? { ...v, definition: now.definition }
          : v
      }),
      functions: objects.functions.map((f) => ({
        ...f,
        returns: call(f.returns),
        args: f.args.map((a) => ({
          ...a,
          type: call(a.type),
          ...(a.default === undefined ? {} : { default: call(a.default) }),
        })),
      })),
      triggers: objects.triggers.map((t) => {
        const texts = ownTexts(t, [old.objects.triggers, next.objects.triggers], (o) => [o.when])
        return {
          ...t,
          table: tableOf(t),
          ...(t.updateOf === undefined
            ? {}
            : { updateOf: t.updateOf.map((c) => names.column(keyOf(t), c)) }),
          ...(t.when === undefined ? {} : { when: texts.get(t.when) ?? t.when }),
        }
      }),
      rls: Object.fromEntries(
        Object.entries(objects.rls).map(([key, mode]) => [names.table(key), mode]),
      ),
      policies: objects.policies.map((p) => {
        const texts = ownTexts(p, [old.objects.policies, next.objects.policies], (o) => [
          o.using,
          o.withCheck,
        ])
        return {
          ...p,
          table: tableOf(p),
          ...(p.using === undefined ? {} : { using: texts.get(p.using) ?? p.using }),
          ...(p.withCheck === undefined
            ? {}
            : { withCheck: texts.get(p.withCheck) ?? p.withCheck }),
        }
      }),
    },
  }
}

/** Gives the scratch tables the names the live ones have. */
async function undoInScratch(
  tx: Driver,
  db: MigrationDb,
  renaming: Renaming,
  scratchName: string,
): Promise<void> {
  const place = (key: string) => {
    const { schema = scratchName, name } = splitTableKey(key)
    return tableRef(name, undefined, schema)
  }
  let aside = 0
  for (const node of undoRenames(renaming, place)) {
    const [action] = node.actions
    if (action?.kind === "rename_table") {
      const { schema } = node.table
      const taken = await tx.query(
        `SELECT 1 AS taken FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2`,
        [schema, action.to],
      )
      // A view can have the name its table had. ALTER TABLE renames every kind of relation.
      if (taken.length > 0) {
        await tx.execute(
          `ALTER TABLE ${quoteTableRef(action.to, "pg", schema)} RENAME TO ${q(`__sumak_aside_${aside++}`)}`,
          [],
        )
      }
    }
    await tx.execute(compileDDL(db, node).sql, [])
  }
}

/** What an excluded table uses stays too, unless the schema declares it: dropping it would fail. */
function withoutExcluded(
  s: PgState,
  excluded: (key: string) => boolean,
  spec: ReturnType<typeof splitSchema>,
): PgState {
  const kept = (o: { readonly name: string; readonly schema?: string }): boolean =>
    !excluded(nsKey(o.schema, o.name))
  const onKept = (o: { readonly table: string; readonly schema?: string }): boolean =>
    !excluded(nsKey(o.schema, o.table))
  const usedEnums = enumsInUse(
    [...s.tables].flatMap(([key, t]) => (excluded(key) ? t.columns.map((c) => c.type) : [])),
    s.objects.enums.map((e) => e.name),
  )
  const others = s.objects.triggers.filter((t) => !onKept(t))
  const usedFunction = (f: IntrospectedFunction): boolean =>
    others.some((t) => t.functionName === f.name && sameNs(t.functionSchema, f.schema))
  const withoutPartitions = (t: LiveTable): LiveTable =>
    t.partitions === undefined
      ? t
      : { ...t, partitions: new Map([...t.partitions].filter(([key]) => !excluded(key))) }
  return {
    tables: new Map(
      [...s.tables]
        .filter(([key]) => !excluded(key))
        .map(([key, t]) => [key, withoutPartitions(t)] as const),
    ),
    matviews: s.matviews.filter(kept),
    objects: {
      ...s.objects,
      enums: s.objects.enums.filter((e) => e.name in spec.enums || !usedEnums.has(e.name)),
      functions: s.objects.functions.filter(
        (f) =>
          spec.functions.some((d) => d.name === f.name && sameNs(d.schema, f.schema)) ||
          !usedFunction(f),
      ),
      views: s.objects.views.filter(kept),
      triggers: s.objects.triggers.filter(onKept),
      rls: Object.fromEntries(Object.entries(s.objects.rls).filter(([key]) => !excluded(key))),
      policies: s.objects.policies.filter(onKept),
    },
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
    ...(l.schema === undefined ? {} : { schema: l.schema }),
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
        ...(l.schema === undefined ? {} : { schema: l.schema }),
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
    : {
        type: "create_policy",
        name: l.name,
        table: l.table,
        ...(l.schema === undefined ? {} : { schema: l.schema }),
      }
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

function liveViewNode(
  name: string,
  definition: string,
  base?: CreateViewNode,
  schema?: string,
): CreateViewNode {
  const node: CreateViewNode = {
    ...(base ?? { type: "create_view", name, ...(schema === undefined ? {} : { schema }) }),
  }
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
  recreateViews: boolean,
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
    const specView = (name: string, schema: string | undefined) =>
      Object.values(spec.views).find((v) => v.name === name && sameNs(v.schema, schema))
    const place = (name: string, schema: string | undefined, user: CreateViewNode | undefined) =>
      user ? user.name : nsKey(schema, name)
    for (const l of live.objects.views) {
      const user = specView(l.name, l.schema)
      const s = scratch.objects.views.find((v) => v.name === l.name && sameNs(v.schema, l.schema))
      const key = place(l.name, l.schema, user)
      if (user && s && s.definition === l.definition) views[key] = user
      else {
        views[key] = liveViewNode(l.name, l.definition, user, l.schema)
        if (!user) out.removals.push(`view ${nsKey(l.schema, l.name)}`)
      }
    }
    for (const m of live.matviews) {
      const user = specView(m.name, m.schema)
      const key = place(m.name, m.schema, user)
      if (user?.materialized) {
        const node = uncomparedView(user, m.definition, recreateViews, out)
        if (user.indexes === undefined) {
          viewIndexes.set(
            node,
            m.indexes.map(({ statement }) => ({
              type: "create_index",
              name: "",
              table: m.name,
              ...(m.schema === undefined ? {} : { schema: m.schema }),
              columns: [],
              definition: statement,
            })),
          )
        } else {
          const made = scratch.matviews.find((v) => v.name === m.name && sameNs(v.schema, m.schema))
          node.indexes = mergeIndexes(user.indexes, m.indexes, made?.indexes ?? [], out)
        }
        views[key] = node
      } else {
        views[key] = { ...liveViewNode(m.name, "", undefined, m.schema), materialized: true }
        if (!user) out.removals.push(`materialized view ${nsKey(m.schema, m.name)}`)
      }
    }
  }

  const functions: CreateFunctionNode[] = []
  if (managed.has("functions")) {
    const sFns = scratch.objects.functions
    const lFns = live.objects.functions
    const usedS = new Set<number>()
    const usedL = new Set<IntrospectedFunction>()
    for (const user of spec.functions) {
      const si = sFns.findIndex(
        (s, i) =>
          !usedS.has(i) &&
          s.name === user.name &&
          sameNs(s.schema, user.schema) &&
          s.args.length === user.args.length &&
          s.args.every((a, k) => a.name === user.args[k]!.name),
      )
      if (si === -1) continue
      usedS.add(si)
      const s = sFns[si]!
      const l = lFns.find(
        (f) => !usedL.has(f) && f.name === s.name && sameNs(f.schema, s.schema) && sameTypes(f, s),
      )
      if (!l) continue
      usedL.add(l)
      functions.push(same(s, l) ? user : mergedFunction(user, s, l))
    }
    for (const l of lFns) {
      if (usedL.has(l)) continue
      functions.push(liveFunctionNode(l))
      if (!spec.functions.some((f) => f.name === l.name && sameNs(f.schema, l.schema))) {
        out.removals.push(
          `function ${nsKey(l.schema, l.name)}(${l.args.map((a) => a.type).join(", ")})`,
        )
      }
    }
  }

  const triggers: CreateTriggerNode[] = []
  if (managed.has("triggers")) {
    const same3 = (a: { name: string; table: string; schema?: string }, b: typeof a): boolean =>
      a.name === b.name && a.table === b.table && sameNs(a.schema, b.schema)
    for (const l of live.objects.triggers) {
      const user = spec.triggers.find((t) => same3(t, l))
      const s = scratch.objects.triggers.find((t) => same3(t, l))
      if (user && s && same(s, l)) triggers.push(user)
      else {
        triggers.push(liveTriggerNode(l, user))
        const table = nsKey(l.schema, l.table)
        if (!user && !removedTables.has(table)) out.removals.push(`trigger ${l.name} on ${table}`)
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
    const same3 = (a: { name: string; table: string; schema?: string }, b: typeof a): boolean =>
      a.name === b.name && a.table === b.table && sameNs(a.schema, b.schema)
    for (const l of live.objects.policies) {
      const user = spec.policies.find((p) => same3(p, l))
      const s = scratch.objects.policies.find((p) => same3(p, l))
      if (user && s && same(s, l)) policies.push(user)
      else {
        policies.push(livePolicyNode(l, user))
        const table = nsKey(l.schema, l.table)
        if (!user && !removedTables.has(table)) out.removals.push(`policy ${l.name} on ${table}`)
      }
    }
  }

  return { enums, views, functions, triggers, rls, policies }
}

function liveSequenceDef(row: LiveSequenceRow, ownedBy: string | undefined): SequenceDef {
  return {
    __brand: "sumak.sequence",
    as: row.type as SequenceType,
    start: Number(row.start),
    increment: Number(row.inc),
    minValue: Number(row.min),
    maxValue: Number(row.max),
    cache: Number(row.cache),
    cycle: row.cycle,
    ...(ownedBy === undefined ? {} : { ownedBy }),
  }
}

function mergeSequences(
  spec: ReturnType<typeof splitSchema>,
  managed: ReadonlySet<SchemaKind>,
  live: readonly LiveSequence[],
  out: Outcome,
): Record<string, SequenceDef> {
  const sequences: Record<string, SequenceDef> = {}
  if (!managed.has("sequences")) return sequences
  for (const l of live) {
    const user = spec.sequences[l.key]
    if (user === undefined && l.owned) continue
    if (user !== undefined && sameSequence(user, l.def)) {
      sequences[l.key] = user
      continue
    }
    sequences[l.key] = user?.ownedBy === undefined ? l.def : { ...l.def, ownedBy: user.ownedBy }
    if (user === undefined) out.removals.push(`sequence ${l.key}`)
  }
  return sequences
}

const toRoleDef = (r: IntrospectedRole): RoleDef => ({
  __brand: "sumak.role",
  login: r.login,
  superuser: r.superuser,
  inherit: r.inherit,
  createdb: r.createdb,
  createrole: r.createrole,
  replication: r.replication,
  bypassrls: r.bypassrls,
  connectionLimit: r.connectionLimit,
})

async function readRoles(driver: Driver, names: readonly string[]): Promise<Map<string, RoleDef>> {
  return new Map((await readRoleRows(driver, names)).map((r) => [r.name, toRoleDef(r)]))
}

async function readGrants(
  driver: Driver,
  namespaces: readonly string[],
  roles: readonly string[],
  qualify: Qualify,
): Promise<GrantDef[]> {
  const rows = await readGrantRows(driver, namespaces, roles)
  return rows.map((r) => ({
    __brand: "sumak.grant",
    privileges: [r.privilege],
    table: qualify(r.namespace, r.table),
    role: r.role,
  }))
}

function mergeRoles(
  spec: ReturnType<typeof splitSchema>,
  live: ReadonlyMap<string, RoleDef>,
): Record<string, RoleDef> {
  const roles: Record<string, RoleDef> = {}
  for (const [name, def] of live) {
    const user = spec.roles[name]
    roles[name] = user !== undefined && sameRole(user, def) ? user : def
  }
  return roles
}

interface LiveSequenceRow extends SequenceRow {
  owned: boolean
}

async function readSequences(
  driver: Driver,
  namespaces: readonly string[],
  qualify: Qualify,
): Promise<LiveSequence[]> {
  const rows = await sequenceRows<LiveSequenceRow>(
    driver,
    namespaces,
    notExtensionOwned("c"),
    `,
            EXISTS (SELECT 1 FROM pg_depend d
                     WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                       AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')) AS owned`,
  )
  return rows.map((r) => ({
    key: qualify(r.ns, r.name),
    def: liveSequenceDef(r, undefined),
    owned: r.owned,
  }))
}

async function existingNamespaces(driver: Driver, names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return []
  const rows = (await driver.query(
    `SELECT nspname FROM pg_namespace WHERE nspname IN (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
    [...names],
  )) as { nspname: string }[]
  const present = new Set(rows.map((r) => r.nspname))
  return names.filter((n) => present.has(n))
}

function compose(
  spec: ReturnType<typeof splitSchema>,
  managed: ReadonlySet<SchemaKind>,
  live: PgState,
  scratch: PgState,
  entriesByTable: Map<string, Entry[]>,
  sequences: readonly LiveSequence[],
  schemas: readonly string[],
  roles: ReadonlyMap<string, RoleDef>,
  grants: readonly GrantDef[],
  excluded: (key: string) => boolean,
  recreateViews: boolean,
  renaming: Renaming,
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
        ignoreExcludedReferences(
          name,
          l,
          scratch.tables.get(name),
          entriesByTable.get(name) ?? [],
          excluded,
          out,
        ),
        scratch.tables.get(name),
        out,
        "pg",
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
  const merged = mergeObjects(spec, managed, live, scratch, removed, out, recreateViews)
  const objects = {
    ...(renaming.empty ? merged : renameObjects({ ...merged, grants: [] }, renaming.backward)),
    schemas: schemas.filter((name) => {
      if (spec.schemas.includes(name)) return true
      if (!managed.has("schemas")) return false
      out.removals.push(`schema ${name}`)
      return true
    }),
    sequences: mergeSequences(spec, managed, sequences, out),
    roles: mergeRoles(spec, roles),
    grants,
  }
  return {
    before: {
      __brand: "sumak.schema",
      tables: restoreNames(tables, renaming),
      objects,
    } as unknown as SchemaLike,
    removals: out.removals,
    warnings: out.warnings,
  }
}

async function namespacesToRead(
  driver: Driver,
  options: PgLiveOptions,
  declared: readonly string[],
): Promise<string[]> {
  const { namespace, namespaces, schemas } = options
  if (schemas === undefined) {
    return [...new Set(namespaces ?? declared)].filter((n) => n !== namespace)
  }
  const matches = compileGlobs(schemas, "schemas")
  const named = new Set(namespaces ?? [])
  const missed = declared.find((n) => n !== namespace && !named.has(n) && matches(n) === undefined)
  if (missed !== undefined) {
    throw new InvalidConfigError(
      `the schema declares the namespace "${missed}", which no pattern of schemas selects: ${schemas.map((p) => `"${p}"`).join(", ")}`,
      "schemas",
    )
  }
  const live = await matchingNamespaces(driver, schemas)
  return [...new Set([...named, ...declared, ...live])].filter((n) => n !== namespace)
}

export async function readLivePg(
  db: MigrationDb,
  desired: SchemaLike,
  options: PgLiveOptions,
): Promise<LiveSchema> {
  const { namespace, excluded, recreateViews, renames } = options
  const driver = db.driverOrNull()
  if (!driver) throw new MigrationRequiresDriverError("readLiveSchema")
  const spec = splitSchema(desired)
  const managed: ReadonlySet<SchemaKind> = isSchema(desired) ? managedKinds(desired) : new Set()
  const desiredTables = normalizeSchema(spec.tables)
  const extra = await namespacesToRead(driver, options, spec.schemas)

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
    __brand: "sumak.schema",
    tables: scratchTables,
    objects: {
      schemas: spec.schemas,
      sequences: spec.sequences,
      roles: {},
      grants: [],
      enums: spec.enums,
      views: spec.views,
      functions: spec.functions,
      triggers: spec.triggers,
      rls: spec.rls,
      policies: spec.policies,
    },
  } as unknown as SchemaLike

  let result: LiveSchema | undefined
  try {
    await runInTransaction(driver, "pg", async (tx) => {
      await tx.execute(`SET LOCAL search_path TO ${q(namespace)}`, [])
      const present = await existingNamespaces(tx, extra)
      const liveKey: Qualify = (ns, name) => (ns === namespace ? name : `${ns}.${name}`)
      const readAll = async (): Promise<PgState> => {
        const state = await readState(tx, namespace, liveKey, namespace)
        for (const ns of present) absorb(state, await readState(tx, ns, liveKey, namespace))
        return state
      }
      const all = await readAll()
      const renaming = renamingOf(
        renames,
        shapeOfLive(all.tables, excluded),
        shapeOfTables(desiredTables),
      )
      const found = withoutExcluded(all, excluded, spec)
      const holdsExcluded = (ns: string): boolean =>
        [...all.tables.keys(), ...all.objects.views.map((v) => nsKey(v.schema, v.name))]
          .concat(all.matviews.map((v) => nsKey(v.schema, v.name)))
          .some((key) => key.startsWith(`${ns}.`) && excluded(key))
      const liveSequences = managed.has("sequences")
        ? await readSequences(tx, [namespace, ...present], liveKey)
        : []
      const roleNames = managed.has("roles") ? Object.keys(spec.roles) : []
      const liveRoles = await readRoles(tx, roleNames)
      const liveGrants = managed.has("grants")
        ? (await readGrants(tx, [namespace, ...present], roleNames, liveKey)).filter(
            (g) => !excluded(g.table),
          )
        : []
      if (
        isEmpty(found, managed) &&
        present.length === 0 &&
        liveSequences.length === 0 &&
        liveRoles.size === 0
      ) {
        result = { before: {}, removals: [], warnings: [] }
        throw new RolledBack()
      }
      const scratchName = `sumak_scratch_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
      await tx.execute(`CREATE SCHEMA ${q(scratchName)}`, [])
      const declared = present.filter((ns) => spec.schemas.includes(ns))
      for (const [i, ns] of declared.entries()) {
        await tx.execute(`ALTER SCHEMA ${q(ns)} RENAME TO ${q(`${scratchName}_live${i}`)}`, [])
      }
      await tx.execute(`SET LOCAL search_path TO ${q(scratchName)}, ${q(namespace)}`, [])
      for (const name of roleNames) {
        if (!liveRoles.has(name)) {
          await tx.execute(compileDDL(db, createRoleNode(name, spec.roles[name]!)).sql, [])
        }
      }
      for (const node of diffSchemas({}, scratchDesired)) {
        const step = compileDDL(db, node)
        await tx.execute(step.sql, step.params)
      }
      const scratchKey: Qualify = (ns, name) => (ns === scratchName ? name : `${ns}.${name}`)
      const readScratch = async (): Promise<PgState> => {
        const state = await readState(tx, scratchName, scratchKey, scratchName)
        for (const ns of extra.filter((n) => spec.schemas.includes(n)))
          absorb(state, await readState(tx, ns, scratchKey, scratchName))
        return state
      }
      const scratch = await readScratch()
      let live = found
      if (!renaming.empty) {
        await undoInScratch(tx, db, renaming, scratchName)
        live = underNewNames(found, renaming.forward, await readScratch(), scratch)
        noteRenamed(live.tables, renaming)
      }
      result = compose(
        spec,
        managed,
        live,
        scratch,
        entriesByTable,
        liveSequences,
        present.filter((ns) => spec.schemas.includes(ns) || !holdsExcluded(ns)),
        liveRoles,
        liveGrants,
        excluded,
        recreateViews,
        renaming,
      )
      throw new RolledBack()
    })
  } catch (err) {
    if (!(err instanceof RolledBack)) throw err
  }
  return result!
}
