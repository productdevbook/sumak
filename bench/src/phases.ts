import { writeFileSync } from "node:fs"
import { Session } from "node:inspector/promises"

import pg from "pg"

import type { Result } from "./scenarios.ts"

/** Runs one marked app of PostgreSQL in a new process and says when each phase of its start ended. */

export interface PhasesOutput {
  /** The start, then the end of each phase: microseconds of `process.hrtime()`. */
  readonly marks: readonly number[]
  readonly query: Result
}

/** Microseconds between two samples: a cold start is over in some milliseconds. */
const SAMPLING_INTERVAL = 50

const now = (): number => Number(process.hrtime.bigint()) / 1000

const [app, profile] = process.argv.slice(2) as [app: string, profile?: string]
const client = new pg.Pool()
const marks: number[] = []
Object.assign(globalThis, { coldMark: () => void marks.push(now()) })

let session: Session | undefined
if (profile !== undefined) {
  session = new Session()
  session.connect()
  await session.post("Profiler.enable")
  await session.post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL })
  await session.post("Profiler.start")
}
marks.push(now())
const { first } = (await import(app)) as { first: (client: unknown) => Result }
const query = first(client)
marks.push(now())
if (session !== undefined) {
  const stopped = await session.post("Profiler.stop")
  writeFileSync(profile!, JSON.stringify(stopped.profile))
}
const output: PhasesOutput = { marks, query }
process.stdout.write(JSON.stringify(output), () => process.exit(0))
