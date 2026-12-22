import type { CreateTriggerNode } from "../ast/ddl-nodes.ts"
import { compileDDL } from "../builder/ddl/db.ts"
import type { Driver } from "../driver/types.ts"
import { parseTrigger, readTriggers, sameTrigger } from "../introspect/triggers.ts"
import type { FoundTrigger } from "../introspect/triggers.ts"
import type { SQLDialect } from "../types.ts"
import type { MigrationDb } from "./db.ts"
import { raw } from "./live-shared.ts"
import type { Outcome } from "./live-shared.ts"
import type { Renaming } from "./renames.ts"

interface LiveTriggerInput {
  readonly db: MigrationDb
  readonly driver: Driver
  readonly dialect: Exclude<SQLDialect, "pg">
  readonly namespace?: string
  readonly declared: readonly CreateTriggerNode[]
  readonly tables: Readonly<Record<string, unknown>>
  readonly excluded: (table: string) => boolean
  readonly renaming: Renaming
  /** Of a trigger the schema does not declare: not its business, or one the plan makes anew. */
  readonly standing?: (name: string) => "foreign" | "replaced" | undefined
  readonly out: Outcome
}

function liveNode({ name, table, parsed }: FoundTrigger, dialect: string): CreateTriggerNode {
  return {
    type: "create_trigger",
    name,
    table,
    timing: parsed?.timing ?? "AFTER",
    events: [...(parsed?.events ?? [])],
    ...(parsed?.updateOf === undefined ? {} : { updateOf: [...parsed.updateOf] }),
    ...(parsed?.when === undefined ? {} : { when: raw(parsed.when) }),
    forEach: "ROW",
    functionName: "",
    body: { [dialect]: [raw(parsed?.body ?? "")] },
  }
}

/**
 * The live triggers for the `before` side, under the names the database has. One whose text says
 * what the schema prints is the schema's own node, so the diff finds nothing in it.
 */
export async function readLiveTriggers(input: LiveTriggerInput): Promise<CreateTriggerNode[]> {
  const { db, dialect, declared, renaming, out } = input
  const { forward, backward } = renaming
  const nodes: CreateTriggerNode[] = []
  for (const found of await readTriggers(input.driver, dialect, input.namespace)) {
    if (input.excluded(found.table)) continue
    const table = forward.table(found.table)
    const label = `trigger ${found.name} on ${table}`
    const user = declared.find((t) => t.name === found.name && t.table === table)
    if (user === undefined) {
      const standing = input.standing?.(found.name)
      if (standing === "foreign") continue
      nodes.push(liveNode(found, dialect))
      if (standing === undefined && Object.hasOwn(input.tables, table)) out.removals.push(label)
      continue
    }
    if (found.parsed === undefined) {
      out.warnings.push(`${label} is not compared: its text is encrypted or cannot be read`)
    }
    for (const clause of found.beyond) out.warnings.push(`${label}: ${clause} is not compared`)
    const wanted = parseTrigger(compileDDL(db, user).sql, dialect)
    const same =
      found.parsed === undefined ||
      (wanted !== undefined && sameTrigger(wanted, found.parsed, dialect))
    if (!same) {
      nodes.push(liveNode(found, dialect))
      continue
    }
    nodes.push({
      ...user,
      table: found.table,
      ...(user.updateOf === undefined
        ? {}
        : { updateOf: user.updateOf.map((c) => backward.column(table, c)) }),
    })
  }
  return nodes
}
