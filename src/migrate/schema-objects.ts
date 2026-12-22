import type {
  AlterTypeAddValueNode,
  CreateIndexNode,
  CreateTypeEnumNode,
  CreateViewNode,
  DDLNode,
  DropTypeNode,
  DropViewNode,
} from "../ast/ddl-nodes.ts"
import { SumakError } from "../errors.ts"
import { joinTableKey } from "../schema/table-key.ts"

export class EnumMigrationError extends SumakError {
  readonly code = "SUMAK_MIGRATE_ENUM"
  constructor(message: string) {
    super(message)
    this.name = "EnumMigrationError"
  }
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) return ""
  return JSON.stringify(value, (_k, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  )
}

export type EnumsMap = Readonly<Record<string, readonly string[]>>
export type ViewsMap = Readonly<Record<string, CreateViewNode>>

export interface EnumDiff {
  create: DDLNode[]
  /** `ADD VALUE` steps: a value is usable only after the transaction that added it has committed. */
  addValues: DDLNode[]
  drop: DDLNode[]
  removed: string[]
  /** Enums that lose or reorder values and are built anew. */
  rebuilt: { name: string; values: readonly string[] }[]
}

export function diffEnums(before: EnumsMap, after: EnumsMap, rebuild = false): EnumDiff {
  const rebuilt: EnumDiff["rebuilt"] = []
  const addValues: DDLNode[] = []
  const create: DDLNode[] = []
  const drop: DDLNode[] = []
  const removed: string[] = []
  for (const [name, values] of Object.entries(after)) {
    const old = before[name]
    if (!old) {
      create.push({
        type: "create_type_enum",
        name,
        values: [...values],
      } satisfies CreateTypeEnumNode)
      continue
    }
    if (rebuild && !keepsOrder(old, values)) rebuilt.push({ name, values })
    else addValues.push(...enumValueChanges(name, old, values))
  }
  for (const name of Object.keys(before)) {
    if (after[name]) continue
    removed.push(name)
    drop.push({ type: "drop_type", names: [name], ifExists: true } satisfies DropTypeNode)
  }
  return { create, addValues, drop, removed, rebuilt }
}

function keepsOrder(before: readonly string[], after: readonly string[]): boolean {
  const kept = after.filter((v) => before.includes(v))
  return kept.length === before.length && kept.every((v, i) => v === before[i])
}

function enumValueChanges(
  name: string,
  before: readonly string[],
  after: readonly string[],
): AlterTypeAddValueNode[] {
  const afterSet = new Set(after)
  const gone = before.filter((v) => !afterSet.has(v))
  if (gone.length > 0) {
    throw new EnumMigrationError(
      `enum "${name}": cannot remove value(s) ${gone.map((v) => `'${v}'`).join(", ")} — ` +
        "PostgreSQL cannot drop an enum value without rebuilding the type; " +
        "pass enumRebuild: true to plan the rebuild",
    )
  }
  const beforeSet = new Set(before)
  const surviving = after.filter((v) => beforeSet.has(v))
  if (surviving.some((v, i) => v !== before[i])) {
    throw new EnumMigrationError(
      `enum "${name}": cannot reorder existing values — PostgreSQL fixes enum sort order at ` +
        "creation; pass enumRebuild: true to rebuild the type",
    )
  }
  const out: AlterTypeAddValueNode[] = []
  after.forEach((value, i) => {
    if (beforeSet.has(value)) return
    const node: AlterTypeAddValueNode = { type: "alter_type_add_value", name, value }
    const hasOldAfter = after.slice(i + 1).some((v) => beforeSet.has(v))
    if (i > 0) {
      if (hasOldAfter) node.position = { kind: "AFTER", existing: after[i - 1]! }
    } else if (hasOldAfter) {
      node.position = { kind: "BEFORE", existing: after.find((v) => beforeSet.has(v))! }
    }
    out.push(node)
  })
  return out
}

export function enumsInUse(dataTypes: Iterable<string>, names: readonly string[]): Set<string> {
  const used = new Set<string>()
  for (const raw of dataTypes) {
    const base = raw.replace(/(?:\[\])+$/, "").replaceAll('"', "")
    if (names.includes(base)) used.add(base)
  }
  return used
}

export interface ViewDiff {
  dropFirst: DDLNode[]
  create: DDLNode[]
  /** The views on both sides that are dropped and created again. */
  rebuilt: ReadonlySet<string>
}

/**
 * The indexes of a live materialized view whose schema does not list any. A DROP takes them along,
 * so a rebuild puts them back.
 */
export const viewIndexes = new WeakMap<CreateViewNode, readonly CreateIndexNode[]>()

export function diffViews(
  before: ViewsMap,
  after: ViewsMap,
  ignoreRemovals: boolean,
  droppedFunctions: ReadonlySet<string>,
  indexesOf: (view: CreateViewNode) => readonly DDLNode[],
): ViewDiff {
  const beforeDeps = viewDeps(before)
  const afterDeps = viewDeps(after)

  const rebuild = new Set<string>()
  const removed = new Set<string>()
  for (const name of Object.keys(before)) {
    if (!after[name]) removed.add(name)
    else if (
      canonicalJson(withoutIndexes(before[name]!)) !==
        canonicalJson(withoutIndexes(after[name]!)) ||
      [...callNames(viewQuery(before[name]!))].some((f) => droppedFunctions.has(f))
    ) {
      rebuild.add(name)
    }
  }

  let grew = true
  while (grew) {
    grew = false
    for (const [name, deps] of beforeDeps) {
      if (!after[name] || rebuild.has(name)) continue
      if ([...deps].some((d) => rebuild.has(d) || removed.has(d))) {
        rebuild.add(name)
        grew = true
      }
    }
  }

  const toDrop = [...removed, ...rebuild]
  const dropFirst: DDLNode[] = topoOrder(toDrop, beforeDeps)
    .reverse()
    .filter((n) => !(removed.has(n) && ignoreRemovals))
    .map((n) => dropViewNode(before[n]!))

  const toCreate = Object.keys(after).filter((n) => !before[n] || rebuild.has(n))
  const create: DDLNode[] = topoOrder(toCreate, afterDeps).flatMap((n): DDLNode[] => {
    const view = after[n]!
    const kept = view.materialized && before[n] ? viewIndexes.get(before[n]!) : undefined
    return [withoutIndexes(view), ...(view.indexes === undefined ? (kept ?? []) : indexesOf(view))]
  })
  return { dropFirst, create, rebuilt: rebuild }
}

function withoutIndexes({ indexes: _indexes, ...view }: CreateViewNode): CreateViewNode {
  return view
}

function dropViewNode(node: CreateViewNode): DropViewNode {
  const out: DropViewNode = { type: "drop_view", name: node.name, ifExists: true }
  if (node.materialized) out.materialized = true
  return out
}

export function viewDeps(views: ViewsMap): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const [name, node] of Object.entries(views)) {
    const refs = new Set<string>()
    collectTableRefs(viewQuery(node), refs)
    out.set(name, new Set([...refs].filter((r) => r !== name && views[r] !== undefined)))
  }
  const named = new Map<string, string[]>()
  for (const [name, node] of Object.entries(views)) {
    const text = rawText(node.asSelect) + rawText(node.asRaw)
    if (text === "") continue
    const words = new Set(text.match(/[\p{L}\p{N}_$]+/gu))
    // A word can be an alias or a column: one that names a view reading from this one is no source.
    named.set(
      name,
      Object.keys(views).filter((v) => v !== name && words.has(v) && !reaches(out, v, name)),
    )
  }
  for (const [name, others] of named) for (const other of others) out.get(name)!.add(other)
  return out
}

function reaches(
  deps: ReadonlyMap<string, ReadonlySet<string>>,
  from: string,
  to: string,
  seen: Set<string> = new Set(),
): boolean {
  if (from === to) return true
  if (seen.has(from)) return false
  seen.add(from)
  return [...(deps.get(from) ?? [])].some((d) => reaches(deps, d, to, seen))
}

/** The SQL text inside a node: a view it names is a dependency the AST does not show. */
function rawText(value: unknown): string {
  if (value === null || typeof value !== "object") return ""
  if (Array.isArray(value)) return value.map(rawText).join("")
  if (noted.get(value)?.tables !== undefined) return ""
  const obj = value as Record<string, unknown>
  const own = obj["type"] === "raw" && typeof obj["sql"] === "string" ? ` ${obj["sql"]} ` : ""
  return own + Object.values(obj).map(rawText).join("")
}

const viewQuery = (node: CreateViewNode): unknown => node.asSelect ?? node.asRaw

interface References {
  readonly tables?: readonly string[] | undefined
  readonly calls?: readonly string[] | undefined
}

const noted = new WeakMap<object, References>()

/** Say what a raw part of a snapshot reads and calls; its text does not tell. */
export function noteReferences<T extends object>(node: T, references: References): T {
  noted.set(node, references)
  return node
}

/** The tables and views a query names, as table keys. */
export function tableNames(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (value === null || typeof value !== "object") return into
  const obj = value as Record<string, unknown>
  if (obj["type"] === "table_ref" && typeof obj["name"] === "string") {
    into.add(joinTableKey(obj["schema"] as string | undefined, obj["name"]))
  }
  for (const v of Object.values(obj)) tableNames(v, into)
  return into
}

function collectTableRefs(value: unknown, into: Set<string>): void {
  if (value === null || typeof value !== "object") return
  if (Array.isArray(value)) {
    for (const v of value) collectTableRefs(v, into)
    return
  }
  const obj = value as Record<string, unknown>
  if (obj["type"] === "table_ref" && typeof obj["name"] === "string") into.add(obj["name"])
  for (const name of noted.get(obj)?.tables ?? []) into.add(name)
  for (const v of Object.values(obj)) collectTableRefs(v, into)
}

export function callNames(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (value === null || typeof value !== "object") return into
  if (Array.isArray(value)) {
    for (const v of value) callNames(v, into)
    return into
  }
  const obj = value as Record<string, unknown>
  if (obj["type"] === "function_call" && typeof obj["name"] === "string") into.add(obj["name"])
  for (const name of noted.get(obj)?.calls ?? []) into.add(name)
  for (const v of Object.values(obj)) callNames(v, into)
  return into
}

export function topoOrder(names: string[], deps: Map<string, Set<string>>): string[] {
  const inSet = new Set(names)
  const ordered: string[] = []
  const visited = new Set<string>()
  const visit = (n: string): void => {
    if (visited.has(n)) return
    visited.add(n)
    for (const d of deps.get(n) ?? []) if (inSet.has(d)) visit(d)
    ordered.push(n)
  }
  for (const n of names) visit(n)
  return ordered
}
