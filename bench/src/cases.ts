import { freshScenarios } from "./fresh.ts"
import { PREPARED_ARGS, preparedScenarios } from "./prepared.ts"
import { rowsScenarios } from "./rows.ts"
import { scenarios } from "./scenarios.ts"
import type { Result } from "./scenarios.ts"

export type Library = "sumak" | "kysely" | "drizzle"

export type Group = "compile" | "fresh" | "prepared" | "run"

interface Named {
  readonly name: string
  readonly group: Group
  /** Where a library could not be used the way the others are. */
  readonly note?: string
}

/** `make` sets the library up; the function it returns is what is timed. */
export type Case = Named &
  (
    | { readonly kind: "query"; readonly make: Record<Library, () => () => Result> }
    | {
        readonly kind: "rows"
        readonly make: Record<Library, () => () => PromiseLike<readonly { readonly id: number }[]>>
      }
  )

const RAW = "kysely and drizzle have no function for it: a raw template in both"
const DRIZZLE_RAW = "drizzle has no builder for it: a raw template"

const NOTES: Readonly<Record<string, string>> = {
  "select-coalesce": DRIZZLE_RAW,
  "select-case-when": DRIZZLE_RAW,
  "window-row-number": DRIZZLE_RAW,
  "select-window-rank": DRIZZLE_RAW,
  "merge-not-matched-by-source-bench": DRIZZLE_RAW,
  "select-named-window":
    "kysely has no WINDOW clause: the whole statement is a raw template; drizzle writes the window twice",
  "select-percentile": RAW,
  "select-json-value": RAW,
  "select-is-json": RAW,
  "select-count-any-value": RAW,
  "select-regex-replace": RAW,
  "select-extract-month": RAW,
  "select-date-trunc": RAW,
  "select-stddev-group": RAW,
  "select-position": RAW,
  "select-array-length": RAW,
  "select-power": RAW,
}

const noted = (name: string) => {
  const note = NOTES[name]
  return note === undefined ? {} : { note }
}

export const cases: readonly Case[] = [
  ...scenarios.map(({ name, sumak, kysely, drizzle }): Case => ({
    kind: "query",
    name,
    group: "compile",
    ...noted(name),
    make: { sumak: () => sumak, kysely: () => kysely, drizzle: () => drizzle },
  })),
  ...freshScenarios.map(({ name, sumak, kysely, drizzle }): Case => {
    const counted = (run: typeof sumak) => () => {
      let n = 0
      return () => run(n++)
    }
    return {
      kind: "query",
      name,
      group: "fresh",
      make: { sumak: counted(sumak), kysely: counted(kysely), drizzle: counted(drizzle) },
    }
  }),
  ...preparedScenarios.map(({ name, sumak, kysely, drizzle }): Case => {
    const call = (make: typeof sumak) => () => {
      const fill = make()
      return () => fill(PREPARED_ARGS)
    }
    return {
      kind: "query",
      name,
      group: "prepared",
      make: { sumak: call(sumak), kysely: call(kysely), drizzle: call(drizzle) },
    }
  }),
  ...rowsScenarios.map(({ name, sumak, kysely, drizzle }): Case => ({
    kind: "rows",
    name,
    group: "run",
    make: { sumak, kysely, drizzle },
  })),
]

export function caseOf(name: string): Case {
  const found = cases.find((case_) => case_.name === name)
  if (found === undefined) throw new Error(`there is no scenario ${name}`)
  return found
}
