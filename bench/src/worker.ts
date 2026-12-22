import { cases } from "./cases.ts"
import type { Group, Library } from "./cases.ts"
import { sunk, timerOf, warm } from "./timing.ts"
import type { Timer } from "./timing.ts"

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
  /** The cases that were still getting faster when their warm-up ended. */
  readonly unsettled: readonly string[]
  readonly failures: Record<string, string>
  readonly sink: number
}

const SLICES = 5

async function main({ library, first, warmMs, sliceMs }: WorkerOptions): Promise<void> {
  const from = first % cases.length
  const times: Record<string, number> = {}
  const failures: Record<string, string> = {}
  const timers = new Map<string, Timer>()
  const failed = (name: string, error: unknown): void => {
    failures[name] = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    timers.delete(name)
  }

  for (const case_ of [...cases.slice(from), ...cases.slice(0, from)]) {
    try {
      timers.set(case_.name, timerOf(case_, library))
    } catch (error) {
      failed(case_.name, error)
    }
  }
  // Every case is warmed up before the first is timed, so none is timed while the library's code
  // has seen only that one.
  const unsettled = await warm(timers, warmMs, failed)
  for (const [name, timer] of timers) {
    try {
      globalThis.gc?.()
      const slices: number[] = []
      for (let i = 0; i < SLICES; i++) slices.push(await timer(sliceMs))
      times[name] = slices.toSorted((a, b) => a - b)[SLICES >> 1]!
    } catch (error) {
      failed(name, error)
    }
  }
  const output: WorkerOutput = {
    cases: cases.map(({ name, group, note }) => ({
      name,
      group,
      ...(note === undefined ? {} : { note }),
    })),
    times,
    unsettled,
    failures,
    sink: sunk(),
  }
  process.stdout.write(JSON.stringify(output))
}

await main(JSON.parse(process.argv[2]!) as WorkerOptions)
