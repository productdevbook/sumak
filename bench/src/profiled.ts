import { performance } from "node:perf_hooks"

import { caseOf, cases } from "./cases.ts"
import type { Case } from "./cases.ts"
import { readQuery, readRows, timerOf, warm } from "./timing.ts"

/** Runs one case of sumak, warmed up, for `node --cpu-prof`. */

export interface ProfiledOptions {
  readonly name: string
  readonly warmMs: number
  readonly ms: number
}

export interface ProfiledOutput {
  readonly calls: number
  readonly sink: number
}

const BATCH = 10
let sink = 0

// `isMeasured` in profile.ts finds these two by name: they mark where the warm-up ends.
function measureQuery(case_: Extract<Case, { kind: "query" }>, ms: number): number {
  const run = case_.make.sumak()
  const end = performance.now() + ms
  let calls = 0
  while (performance.now() < end) {
    for (let i = 0; i < BATCH; i++) sink += readQuery(run())
    calls += BATCH
  }
  return calls
}

async function measureRows(case_: Extract<Case, { kind: "rows" }>, ms: number): Promise<number> {
  const run = case_.make.sumak()
  const end = performance.now() + ms
  let calls = 0
  while (performance.now() < end) {
    for (let i = 0; i < BATCH; i++) sink += readRows(await run())
    calls += BATCH
  }
  return calls
}

const { name, warmMs, ms } = JSON.parse(process.argv[2]!) as ProfiledOptions
const case_ = caseOf(name)
for (const other of cases) await timerOf(other, "sumak")(warmMs / 10)
await warm(new Map([[name, timerOf(case_, "sumak")]]), warmMs, (_, error) => {
  throw error
})
globalThis.gc?.()
const calls = case_.kind === "query" ? measureQuery(case_, ms) : await measureRows(case_, ms)
const output: ProfiledOutput = { calls, sink }
process.stdout.write(JSON.stringify(output))
