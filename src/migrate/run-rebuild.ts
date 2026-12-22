import type { CreateTableNode, DDLNode, RebuildCopyNode } from "../ast/ddl-nodes.ts"
import type { Driver } from "../driver/types.ts"
import { DbError, InvalidMigrationPlanError } from "../errors.ts"
import type { CompiledQuery } from "../types.ts"
import { sameCollation } from "../utils/collation.ts"
import { deferrableClause } from "../utils/deferrable.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import type { MigrationDb } from "./db.ts"
import { NO_LIMIT } from "./lock.ts"
import { REBUILD_PREFIX } from "./rebuild-sqlite.ts"
import { dropsForeignKey } from "./split-sql.ts"
import {
  collationOf,
  deferrableKeys,
  isAutoincrement,
  sameNames,
  tableParts,
  undeclarableClauses,
} from "./sqlite-text.ts"

interface PlannedNodes {
  readonly nodes: readonly DDLNode[]
}

const CHECK_TABLE = "__sumak_check"

export function isRebuild(node: DDLNode): node is CreateTableNode & { rebuildOf: string } {
  return node.type === "create_table" && node.rebuildOf !== undefined
}

export async function readFlag(driver: Driver, pragma: string): Promise<boolean> {
  const rows = await driver.query(`PRAGMA ${pragma}`, [])
  return Number(rows[0]?.[pragma] ?? 0) === 1
}

export const send = (db: MigrationDb, sql: string): Promise<unknown> =>
  db.executeCompiledNoRows({ sql, params: [] }, NO_LIMIT)

/**
 * Run `fn` with `foreign_keys` off and put it and `legacy_alter_table` back after it. SQLite
 * ignores the first pragma inside a transaction, and with it on, dropping the old table deletes the
 * rows of every child that cascades.
 */
export async function withoutForeignKeys<T>(conn: MigrationDb, fn: () => Promise<T>): Promise<T> {
  const driver = conn.driverOrNull()!
  const enforced = await readFlag(driver, "foreign_keys")
  const legacy = await readFlag(driver, "legacy_alter_table")
  const restore = async (): Promise<void> => {
    await send(conn, `PRAGMA legacy_alter_table = ${legacy ? "ON" : "OFF"}`)
    if (enforced) await send(conn, "PRAGMA foreign_keys = ON")
  }
  if (enforced) {
    await send(conn, "PRAGMA foreign_keys = OFF")
    if (await readFlag(driver, "foreign_keys")) {
      throw new InvalidMigrationPlanError(
        "this migration rebuilds a SQLite table, which needs foreign_keys off, and SQLite cannot turn it off inside a transaction. Run the migration outside one.",
      )
    }
  }
  let result: T
  try {
    result = await fn()
  } catch (error) {
    await restore().catch(() => {})
    throw error
  }
  await restore()
  return result
}

export interface SchemaObject {
  readonly type: string
  readonly name: string
  readonly tbl_name: string
  readonly sql: string
}

/** The tables, indexes, triggers and views of the database with their text. */
export const objects = async (driver: Driver): Promise<SchemaObject[]> =>
  (await driver.query(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name",
    [],
  )) as unknown as SchemaObject[]

/** SQLite compares names without case, and keeps `ON Users` of a trigger as it was written. */
export const key = (name: string): string => name.toLowerCase()

/** Run the steps of a plan that rebuilds tables, then refuse to commit what a rebuild has broken. */
export async function checkedRebuild<T>(
  tx: MigrationDb,
  plan: PlannedNodes,
  run: (beforeStep: (index: number) => Promise<CompiledQuery | undefined>) => Promise<T>,
): Promise<T> {
  const driver = tx.driverOrNull()!
  const rebuilt = plan.nodes.filter(isRebuild)
  const names = new Map(rebuilt.map((n) => [key(n.rebuildOf), n]))
  for (const n of plan.nodes) {
    if (n.type !== "alter_table" || n.table.name.startsWith(REBUILD_PREFIX)) continue
    for (const a of n.actions) {
      const target = a.kind === "rename_table" ? names.get(key(a.to)) : undefined
      if (target) names.set(key(n.table.name), target)
    }
  }
  const before = (await objects(driver)).filter((o) => names.has(key(o.tbl_name)))
  for (const o of before) {
    if (o.type === "table" && isAutoincrement(o.sql))
      assertKeepsCounter(o.name, names.get(key(o.name))!)
  }

  let legacy: boolean | undefined
  const setLegacy = async (on: boolean): Promise<void> => {
    if (legacy === on) return
    await send(tx, `PRAGMA legacy_alter_table = ${on ? "ON" : "OFF"}`)
    legacy = on
  }
  // A rebuild must leave the views, triggers and children that name the table alone; a rename the
  // user asked for must rewrite them.
  const texts = new Map<string, string>()
  const result = await run(async (index) => {
    const n = plan.nodes[index]!
    const asked =
      n.type === "alter_table" &&
      !n.table.name.startsWith(REBUILD_PREFIX) &&
      n.actions.some((a) => a.kind === "rename_table" || a.kind === "rename_column")
    await setLegacy(!asked)
    if (n.type === "rebuild_copy") await assertCopiesAll(driver, n)
    if (n.type === "drop_table" && n.rebuild === true) {
      for (const o of await objects(driver)) {
        if (key(o.tbl_name) === key(n.table.name)) texts.set(`${o.type} ${o.name}`, o.sql)
      }
    }
    if (n.type !== "rebuild_object") return undefined
    // A rename earlier in the plan has changed the text that was read when it was planned.
    const text = texts.get(`${n.kind} ${n.name}`)
    return text === undefined ? undefined : { sql: text, params: [] }
  })
  await setLegacy(false)

  await assertSchemaParses(tx)
  await assertNothingLost(driver, plan, before)
  await assertForeignKeys(driver)
  return result
}

/** The plan was made earlier, or from a schema written by hand: the table can have other columns. */
async function assertCopiesAll(driver: Driver, node: RebuildCopyNode): Promise<void> {
  const columnsOf = async (table: string): Promise<{ name: string; hidden: number }[]> =>
    (await driver.query(`PRAGMA table_xinfo(${quoteIdentifier(table, "sqlite")})`, [])).map(
      (r) => ({
        name: String(r.name),
        hidden: Number(r.hidden),
      }),
    )
  const table = node.from.name
  const found = await columnsOf(table)
  const target = new Set((await columnsOf(node.to.name)).map((c) => key(c.name)))
  const copied = new Set(node.columns.map((c) => key(c.name)))
  const left = new Set((node.left ?? []).map(key))
  const list = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(", ")

  const lost = found.filter(
    (c) => !left.has(key(c.name)) && !(c.hidden > 1 ? target : copied).has(key(c.name)),
  )
  if (lost.length > 0) {
    throw new InvalidMigrationPlanError(
      `the rebuild was rolled back, it would lose column ${list(lost.map((c) => c.name))} of "${table}", which the plan does not know. Plan from readLiveSchema().`,
    )
  }
  // SQLite can read a quoted name it does not know as a string, and would copy that into every row.
  const absent = node.columns.filter(
    (c) => c.value === undefined && !found.some((f) => key(f.name) === key(c.name)),
  )
  if (absent.length > 0) {
    throw new InvalidMigrationPlanError(
      `the rebuild was rolled back, "${table}" has no column ${list(absent.map((c) => c.name))} to copy. Plan from readLiveSchema().`,
    )
  }

  await assertKeepsForeignKeys(driver, table, {
    marks: (node.droppedKeys ?? []).map((k) => dropsForeignKey(table, k.columns, k.table)),
    leaves: (column) => left.has(column) && !target.has(column),
    advice: () =>
      "The plan does not know it: plan from readLiveSchema(), or declare it in both schemas.",
  })
  const stored = await objects(driver)
  const text = (name: string): string =>
    stored.find((o) => o.type === "table" && key(o.name) === key(name))?.sql ?? ""
  assertKeepsClauses("the rebuild was rolled back", table, text(table), text(node.to.name))
}

interface ForeignKey {
  readonly columns: readonly string[]
  readonly parent: string
}

async function foreignKeysOf(driver: Driver, table: string): Promise<ForeignKey[]> {
  const rows = await driver.query(
    `PRAGMA foreign_key_list(${quoteIdentifier(table, "sqlite")})`,
    [],
  )
  const found = new Map<number, { columns: string[]; parent: string }>()
  for (const r of [...rows].sort((a, b) => Number(a.seq) - Number(b.seq))) {
    const id = Number(r.id)
    const entry = found.get(id) ?? { columns: [], parent: String(r.table) }
    entry.columns.push(String(r.from))
    found.set(id, entry)
  }
  return [...found.values()]
}

const sameKey = (a: ForeignKey, b: ForeignKey): boolean =>
  key(a.parent) === key(b.parent) &&
  a.columns.map(key).sort().join("\0") === b.columns.map(key).sort().join("\0")

/** Compare the live keys of `table` with those of the table made to replace it. */
export async function assertKeepsForeignKeys(
  driver: Driver,
  table: string,
  rules: {
    /** A {@link dropsForeignKey} line for each key that may go; other lines are ignored. */
    readonly marks: readonly string[]
    /** Whether the rebuild gives up a column, by its name in lower case; its keys go with it. */
    readonly leaves: (column: string) => boolean
    /** What to do about the lost keys, from the marks that would let them go. */
    readonly advice: (marks: readonly string[]) => string
  },
): Promise<void> {
  const kept = await foreignKeysOf(driver, `${REBUILD_PREFIX}${table}`)
  const marks = new Set(rules.marks.map(key))
  const markOf = (k: ForeignKey): string => dropsForeignKey(table, k.columns, k.parent)
  const lost = (await foreignKeysOf(driver, table)).filter(
    (k) =>
      !kept.some((other) => sameKey(k, other)) &&
      !marks.has(key(markOf(k))) &&
      !k.columns.some((c) => rules.leaves(key(c))),
  )
  if (lost.length === 0) return
  const list = (names: readonly string[]): string =>
    names.map((n) => quoteIdentifier(n, "sqlite")).join(", ")
  throw new InvalidMigrationPlanError(
    `the rebuild was rolled back, it would lose ${lost.map((k) => `foreign key (${list(k.columns)}) REFERENCES ${list([k.parent])} of ${list([table])}`).join(", ")}. ${rules.advice(lost.map(markOf))}`,
  )
}

export function assertKeepsClauses(
  prefix: string,
  table: string,
  before: string,
  after: string,
): void {
  const keys = deferrableKeys(after)
  for (const { columns, deferrable } of deferrableKeys(before)) {
    const kept = keys.filter((k) => sameNames(k.columns, columns))
    if (!deferrable || kept.length === 0 || kept.some((k) => k.deferrable !== undefined)) continue
    throw new InvalidMigrationPlanError(
      `${prefix}, the foreign key (${columns.map((c) => `"${c}"`).join(", ")}) of "${table}" would lose ${deferrableClause(deferrable)}. Say which it is: deferrable in the schema, true or false, or DEFERRABLE or NOT DEFERRABLE in a file.`,
    )
  }
  const next = tableParts(after)
  for (const { column, text } of tableParts(before)) {
    const target =
      column === undefined
        ? undefined
        : next.find((p) => p.column !== undefined && key(p.column) === key(column))
    if (column !== undefined && target === undefined) continue
    const collation = collationOf(text)
    if (
      target !== undefined &&
      collation !== undefined &&
      !sameCollation(collation, undefined, "sqlite") &&
      collationOf(target.text) === undefined
    ) {
      throw new InvalidMigrationPlanError(
        `${prefix}, column "${column}" of "${table}" would lose COLLATE ${collation}. Say which it is: .collate("${collation}") or .collate("BINARY") in the schema, or the COLLATE clause in a file.`,
      )
    }
    const kept = undeclarableClauses(target?.text ?? "")
    const lost = undeclarableClauses(text).find((c) => !kept.includes(c))
    if (lost === undefined) continue
    const where =
      column === undefined
        ? `constraint ${text.trim().replaceAll(/\s+/g, " ")} of "${table}"`
        : `column "${column}" of "${table}"`
    throw new InvalidMigrationPlanError(
      `${prefix}, ${where} would lose ${lost}, which a schema cannot declare. Rebuild this table by hand.`,
    )
  }
}

function assertKeepsCounter(table: string, node: CreateTableNode): void {
  if (node.withoutRowid || node.columns.some((c) => c.autoIncrement)) return
  const primary =
    node.constraints.find((c) => c.type === "pk_constraint")?.columns ??
    node.columns.filter((c) => c.primaryKey).map((c) => c.name)
  const column = primary.length === 1 ? node.columns.find((c) => c.name === primary[0]) : undefined
  if (column === undefined || !/^(?:integer|(?:big)?serial)$/i.test(column.dataType)) return
  throw new InvalidMigrationPlanError(
    `the rebuild of table "${table}" would lose its AUTOINCREMENT, and ids of deleted rows would be used again. Plan from readLiveSchema(), which carries it over.`,
  )
}

/** Renaming any table makes SQLite parse every view and trigger. */
export async function assertSchemaParses(tx: MigrationDb): Promise<void> {
  const [first, second] = [CHECK_TABLE, `${CHECK_TABLE}_renamed`].map((n) =>
    quoteIdentifier(n, "sqlite"),
  )
  await send(tx, `CREATE TABLE ${first} (x integer)`)
  try {
    await send(tx, `ALTER TABLE ${first} RENAME TO ${second}`)
  } catch (cause) {
    const client = cause instanceof DbError ? cause.cause : cause
    throw new InvalidMigrationPlanError(
      `the rebuild was rolled back, a view or trigger no longer works: ${client instanceof Error ? client.message : String(client)}`,
      { cause },
    )
  }
  await send(tx, `DROP TABLE ${second}`)
}

async function assertNothingLost(
  driver: Driver,
  plan: PlannedNodes,
  before: readonly SchemaObject[],
): Promise<void> {
  const present = new Set((await objects(driver)).map((o) => `${o.type} ${o.name}`))
  for (const n of plan.nodes) {
    if (n.type === "drop_index") present.add(`index ${n.name}`)
    if (n.type === "drop_trigger") present.add(`trigger ${n.name}`)
  }
  const lost = before.filter(
    (o) => (o.type === "index" || o.type === "trigger") && !present.has(`${o.type} ${o.name}`),
  )
  if (lost.length === 0) return
  throw new InvalidMigrationPlanError(
    `the rebuild was rolled back, it would lose ${lost.map((o) => `${o.type} "${o.name}" on "${o.tbl_name}"`).join(", ")}. Plan from readLiveSchema(), which carries them over, or drop them first.`,
  )
}

export async function assertForeignKeys(driver: Driver): Promise<void> {
  const rows = await driver.query("PRAGMA foreign_key_check", [])
  if (rows.length === 0) return
  const shown = rows
    .slice(0, 20)
    .map((r) => `"${String(r.table)}" rowid ${String(r.rowid)} → "${String(r.parent)}"`)
  const more = rows.length > shown.length ? ` and ${rows.length - shown.length} more` : ""
  throw new InvalidMigrationPlanError(
    `the rebuild was rolled back, rows reference a parent that does not exist: ${shown.join(", ")}${more}`,
  )
}
