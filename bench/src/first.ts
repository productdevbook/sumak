import { caseOf } from "./cases.ts"
import type { Library } from "./cases.ts"
import { sunk, timeFirst } from "./timing.ts"

/** Times the first calls of one case in a process that has run nothing else. */

export interface FirstOptions {
  readonly library: Library
  readonly name: string
  readonly calls: number
}

export interface FirstOutput {
  /** Nanoseconds per call. */
  readonly time: number
  readonly sink: number
}

const { library, name, calls } = JSON.parse(process.argv[2]!) as FirstOptions
const output: FirstOutput = { time: await timeFirst(caseOf(name), library, calls), sink: sunk() }
process.stdout.write(JSON.stringify(output))
