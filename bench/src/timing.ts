import { performance } from "node:perf_hooks"

import type { Case, Library } from "./cases.ts"
import type { Result } from "./scenarios.ts"

type Rows = readonly { readonly id: number }[]

let sink = 0
/** What the results added up to. Printing it keeps every call from being optimised away. */
export const sunk = (): number => sink

// Reading a character makes V8 join the pieces of a string built with +=, which a driver would do.
export const readQuery = ({ sql, params }: Result): number =>
  sql.charCodeAt(sql.length - 1) + params.length

export const readRows = (rows: Rows): number => rows.length + rows[rows.length - 1]!.id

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

async function timeRows(run: () => PromiseLike<Rows>, ms: number): Promise<number> {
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

/** Runs a case for that many milliseconds and returns the nanoseconds per call. */
export type Timer = (ms: number) => number | Promise<number>

export function timerOf(case_: Case, library: Library): Timer {
  if (case_.kind === "query") {
    const run = case_.make[library]()
    return (ms) => timeQuery(run, ms)
  }
  const run = case_.make[library]()
  return (ms) => timeRows(run, ms)
}

/** Nanoseconds per call of the first `calls` calls. */
export async function timeFirst(case_: Case, library: Library, calls: number): Promise<number> {
  if (case_.kind === "query") {
    const run = case_.make[library]()
    const start = performance.now()
    for (let i = 0; i < calls; i++) sink += readQuery(run())
    return ((performance.now() - start) * 1e6) / calls
  }
  const run = case_.make[library]()
  const start = performance.now()
  for (let i = 0; i < calls; i++) sink += readRows(await run())
  return ((performance.now() - start) * 1e6) / calls
}

/** A warm-up is cut into this many windows, and goes on for at most `MOST_WINDOWS`. */
export const LEAST_WINDOWS = 5
export const MOST_WINDOWS = 20
const RECENT = 3
const FALL = 0.02

/** Whether the best of the last three windows is no longer 2 % below the best one before them. */
export function settled(times: readonly number[]): boolean {
  if (times.length <= RECENT) return false
  const before = Math.min(...times.slice(0, -RECENT))
  return Math.min(...times.slice(-RECENT)) > before * (1 - FALL)
}

/**
 * Runs every case for at least `warmMs` and until its time per call stops falling, one window of
 * each in turn, so that V8 optimises the code for all of them. Returns the names of those that were
 * still getting faster when the windows ran out.
 */
export async function warm(
  timers: ReadonlyMap<string, Timer>,
  warmMs: number,
  failed: (name: string, error: unknown) => void,
): Promise<string[]> {
  const falling = new Map(
    [...timers].map(([name, timer]) => [name, { timer, seen: [] as number[] }]),
  )
  for (let window = 1; window <= MOST_WINDOWS && falling.size > 0; window++) {
    for (const [name, { timer, seen }] of falling) {
      try {
        seen.push(await timer(warmMs / LEAST_WINDOWS))
        if (window >= LEAST_WINDOWS && settled(seen)) falling.delete(name)
      } catch (error) {
        falling.delete(name)
        failed(name, error)
      }
    }
  }
  return [...falling.keys()]
}
