import type { Driver } from "../driver/types.ts"
import { InvalidMigrationPlanError } from "../errors.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import type { MigrationDb } from "./db.ts"
import { REBUILD_PREFIX } from "./rebuild-sqlite.ts"
import {
  assertForeignKeys,
  assertKeepsClauses,
  assertKeepsForeignKeys,
  assertSchemaParses,
  key,
  objects,
  send,
} from "./run-rebuild.ts"
import { isAutoincrement, outline } from "./sqlite-text.ts"

interface Statement {
  readonly sql: string
  readonly destructive: boolean
}

const quotedNew = `"${REBUILD_PREFIX}((?:[^"]|"")+)"`
const CREATE = new RegExp(`^\\s*CREATE\\s+TABLE\\s+${quotedNew}`, "i")
const COPY = new RegExp(`^\\s*INSERT\\s+INTO\\s+${quotedNew}`, "i")
const RENAME = /^\s*ALTER\s+TABLE\b[\s\S]*\bRENAME\b/i
const RENAME_NEW = new RegExp(`^\\s*ALTER\\s+TABLE\\s+"${REBUILD_PREFIX}`, "i")
const NAME = '"(?:[^"]|"")*"|\\[[^\\]]*\\]|`[^`]*`|[\\w$]+'
const DROP = new RegExp(
  `^\\s*DROP\\s+(INDEX|TRIGGER)\\s+(?:IF\\s+EXISTS\\s+)?(?:(?:${NAME})\\s*\\.\\s*)?(${NAME})`,
  "i",
)
const unquoted = (name: string): string =>
  name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.replace(/^[[`]|[\]`]$/g, "")

const nameIn = (pattern: RegExp, sql: string): string | undefined =>
  pattern.exec(sql)?.[1]?.replaceAll('""', '"')

/**
 * Run the statements of a `-- sumak:rebuild` file, then refuse to commit what a rebuild has
 * broken. The file was written from a snapshot, so what the live table has and the snapshot does
 * not is looked for before its rows are copied.
 */
export async function checkedFileRebuild<T>(
  tx: MigrationDb,
  file: { readonly headers: readonly string[]; readonly statements: readonly Statement[] },
  run: (before: (statement: Statement) => Promise<void>) => Promise<T>,
): Promise<T> {
  const { headers, statements } = file
  const driver = tx.driverOrNull()!
  const rebuilt = new Set(
    statements.flatMap((s) => {
      const table = nameIn(CREATE, s.sql)
      return table === undefined ? [] : [key(table)]
    }),
  )
  const before = (await objects(driver)).filter(
    (o) => (o.type === "index" || o.type === "trigger") && rebuilt.has(key(o.tbl_name)),
  )
  // A rebuild must leave the views, triggers and children that name the table alone; a rename the
  // user asked for must rewrite them.
  let legacy: boolean | undefined
  const setLegacy = async (on: boolean): Promise<void> => {
    if (legacy === on) return
    await send(tx, `PRAGMA legacy_alter_table = ${on ? "ON" : "OFF"}`)
    legacy = on
  }
  const result = await run(async (statement) => {
    await setLegacy(!RENAME.test(statement.sql) || RENAME_NEW.test(statement.sql))
    const table = nameIn(COPY, statement.sql)
    if (table !== undefined) await assertCopyKeeps(driver, table, statement, headers)
  })
  await setLegacy(false)

  await assertSchemaParses(tx)
  const present = new Set((await objects(driver)).map((o) => `${o.type} ${key(o.name)}`))
  for (const { sql } of statements) {
    const [, type, name] = DROP.exec(sql) ?? []
    if (name !== undefined) present.add(`${key(type!)} ${key(unquoted(name))}`)
  }
  const lost = before.filter((o) => !present.has(`${o.type} ${key(o.name)}`))
  if (lost.length > 0) {
    throw new InvalidMigrationPlanError(
      `the rebuild was rolled back, it would lose ${lost.map((o) => `${o.type} "${o.name}" on "${o.tbl_name}"`).join(", ")}. Create it again at the end of the file, or drop it there.`,
    )
  }
  await assertForeignKeys(driver)
  return result
}

async function assertCopyKeeps(
  driver: Driver,
  table: string,
  copy: Statement,
  headers: readonly string[],
): Promise<void> {
  const next = `${REBUILD_PREFIX}${table}`
  const stored = await objects(driver)
  const textOf = (name: string): string =>
    stored.find((o) => o.type === "table" && key(o.name) === key(name))?.sql ?? ""
  const [oldText, newText] = [textOf(table), textOf(next)]
  const columnsOf = (name: string): Promise<Record<string, unknown>[]> =>
    driver.query(`PRAGMA table_xinfo(${quoteIdentifier(name, "sqlite")})`, [])

  const target = await columnsOf(next)
  const names = new Set(target.map((c) => key(String(c.name))))
  if (!copy.destructive) {
    const lost = (await columnsOf(table))
      .map((c) => String(c.name))
      .filter((name) => !names.has(key(name)) && !key(copy.sql).includes(`"${key(name)}"`))
    if (lost.length > 0) {
      throw new InvalidMigrationPlanError(
        `the rebuild was rolled back, it would lose column ${lost.map((n) => `"${n}"`).join(", ")} of "${table}", which the file does not copy. Mark the INSERT with "-- sumak:statement destructive" to drop it.`,
      )
    }
  }
  await assertKeepsForeignKeys(driver, table, {
    marks: headers,
    leaves: (column) => copy.destructive && !names.has(column),
    advice: (marks) =>
      `Add it to the CREATE TABLE in the file, or drop it with this at the top of the file:\n${marks.join("\n")}`,
  })
  assertKeepsClauses("the rebuild was rolled back", table, oldText, newText)
  const primary = target.filter((c) => Number(c.pk) > 0)
  const countsRowids =
    primary.length === 1 &&
    key(String(primary[0]!.type)) === "integer" &&
    !/\bWITHOUT\s+ROWID\b/i.test(outline(newText))
  if (countsRowids && isAutoincrement(oldText) && !isAutoincrement(newText)) {
    throw new InvalidMigrationPlanError(
      `the rebuild was rolled back, table "${table}" would lose its AUTOINCREMENT, and ids of deleted rows would be used again. Add AUTOINCREMENT to the key in the file.`,
    )
  }
}
