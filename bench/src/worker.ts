import { performance } from "node:perf_hooks"

import { cases } from "./cases.ts"
import type { Case, Group, Library } from "./cases.ts"
import type { Result } from "./scenarios.ts"

/** Times every case for one library, in a process of its own, and prints the times as JSON. */

export interface WorkerOptions {
  readonly library: Library
  /** The case to start with; every library of a round has the same one. */
  readonly first: number
  readonly warmMs: number
  readonly sliceMs: number
}

export interface WorkerOutput {
  readonly cases: readonly {
    readonly name: string
    readonly group: Group
    readonly note?: string
  }[]
  /** Nanoseconds per call. */
  readonly times: Record<string, number>
  readonly failures: Record<string, string>
  /** What the results added up to. Printing it keeps every call from being optimised away. */
  readonly sink: number
}

const SLICES = 5
let sink = 0

// Reading a character makes V8 join the pieces of a string built with +=, which a driver would do.
const readQuery = ({ sql, params }: Result): number =>
  sql.charCodeAt(sql.length - 1) + params.length

const readRows = (rows: readonly { readonly id: number }[]): number =>
  rows.length + rows[rows.length - 1]!.id

function timeQuery(run: () => Result, ms: number): number {
  const start = performance.now()
  let last = start
  let calls = 0
  let batch = 1
  for (;;) {
    for (let i = 0; i < batch; i++) sink += readQuery(run())
    calls += batch
    const now = performance.now()
    if (now - start >= ms) return ((now - start) * 1e6) / calls
    if (now - last < ms / 20) batch *= 2
    last = now
  }
}

async function timeRows(
  run: () => PromiseLike<readonly { readonly id: number }[]>,
  ms: number,
): Promise<number> {
  const start = performance.now()
  let last = start
  let calls = 0
  let batch = 1
  for (;;) {
    for (let i = 0; i < batch; i++) sink += readRows(await run())
    calls += batch
    const now = performance.now()
    if (now - start >= ms) return ((now - start) * 1e6) / calls
    if (now - last < ms / 20) batch *= 2
    last = now
  }
}

type Timer = (ms: number) => number | Promise<number>

function timerOf(case_: Case, library: Library): Timer {
  if (case_.kind === "query") {
    const run = case_.make[library]()
    return (ms) => timeQuery(run, ms)
  }
  const run = case_.make[library]()
  return (ms) => timeRows(run, ms)
}

async function main({ library, first, warmMs, sliceMs }: WorkerOptions): Promise<void> {
  const from = first % cases.length
  const ordered = [...cases.slice(from), ...cases.slice(0, from)]
  const times: Record<string, number> = {}
  const failures: Record<string, string> = {}
  const timers = new Map<string, Timer>()
  const attempt = async (name: string, step: () => Promise<void>): Promise<void> => {
    try {
      await step()
    } catch (error) {
      failures[name] = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      timers.delete(name)
    }
  }

  // Every case is warmed up before the first is timed, so none is timed while the library's code
  // has seen only that one.
  for (const case_ of ordered) {
    await attempt(case_.name, async () => {
      const timer = timerOf(case_, library)
      await timer(warmMs)
      timers.set(case_.name, timer)
    })
  }
  for (const [name, timer] of timers) {
    await attempt(name, async () => {
      globalThis.gc?.()
      const slices: number[] = []
      for (let i = 0; i < SLICES; i++) slices.push(await timer(sliceMs))
      times[name] = slices.toSorted((a, b) => a - b)[SLICES >> 1]!
    })
  }
  const output: WorkerOutput = {
    cases: cases.map(({ name, group, note }) => ({
      name,
      group,
      ...(note === undefined ? {} : { note }),
    })),
    times,
    failures,
    sink,
  }
  process.stdout.write(JSON.stringify(output))
}

await main(JSON.parse(process.argv[2]!) as WorkerOptions)
