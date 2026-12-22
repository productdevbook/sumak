import { existsSync, readFileSync } from "node:fs"
import { SourceMap } from "node:module"
import { relative } from "node:path"
import { fileURLToPath } from "node:url"

/** The lines and columns of V8 start at 0. */
export interface CallFrame {
  readonly functionName: string
  readonly url: string
  readonly lineNumber: number
  readonly columnNumber: number
}

/** The part of a `.cpuprofile` file that is read here. */
export interface CpuProfile {
  readonly nodes: readonly {
    readonly id: number
    readonly callFrame: CallFrame
    readonly children?: readonly number[]
  }[]
  /** The node of each sample. */
  readonly samples: readonly number[]
  /** Microseconds between each sample and the one before it. */
  readonly timeDeltas: readonly number[]
}

/** A profile with the clock of `process.hrtime()`, in microseconds. */
export interface TimedProfile extends CpuProfile {
  readonly startTime: number
}

export interface PhasedRun {
  readonly profile: TimedProfile
  /** When the first phase began and when each phase ended, on the clock of the profile. */
  readonly marks: readonly number[]
}

export interface ProfiledFunction {
  readonly name: string
  /** `file:line`; empty for what is no function, such as the garbage collector. */
  readonly at: string
  /** The share of the time in the function itself. */
  readonly self: number
  /** The share of the time in the function and in what it calls. */
  readonly total: number
}

export interface ProfileSummary {
  readonly samples: number
  readonly bySelf: readonly ProfiledFunction[]
  readonly byTotal: readonly ProfiledFunction[]
}

/** The loop in profiled.ts that runs a case after its warm-up. */
export const isMeasured = ({ functionName, url }: CallFrame): boolean =>
  (functionName === "measureQuery" || functionName === "measureRows") &&
  url.endsWith("/bench/src/profiled.ts")

const keyOf = ({ functionName, url, lineNumber, columnNumber }: CallFrame): string =>
  `${url}:${lineNumber}:${columnNumber}:${functionName}`

interface Stack {
  /** The function of a node first, then its callers up to the measured loop, each of them once. */
  readonly keys: readonly string[]
  readonly measured: boolean
}

function stackReader(
  { nodes }: CpuProfile,
  frames: Map<string, CallFrame>,
): (leaf: number) => Stack {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const parents = new Map<number, number>()
  for (const { id, children } of nodes) for (const child of children ?? []) parents.set(child, id)
  const stacks = new Map<number, Stack>()
  return (leaf) => {
    const known = stacks.get(leaf)
    if (known !== undefined) return known
    const keys = new Set<string>()
    let measured = false
    for (let id: number | undefined = leaf; id !== undefined; id = parents.get(id)) {
      const { callFrame } = byId.get(id)!
      if (isMeasured(callFrame)) {
        measured = true
        break
      }
      if (callFrame.functionName === "(root)") break
      const key = keyOf(callFrame)
      keys.add(key)
      frames.set(key, callFrame)
    }
    const stack = { keys: [...keys], measured }
    stacks.set(leaf, stack)
    return stack
  }
}

/** The time in each function, by the key of its frame. */
class Tally {
  readonly #self = new Map<string, number>()
  readonly #total = new Map<string, number>()
  #all = 0

  add(keys: readonly string[], time: number): void {
    this.#all += time
    const [leaf] = keys
    if (leaf !== undefined) this.#self.set(leaf, (this.#self.get(leaf) ?? 0) + time)
    for (const key of keys) this.#total.set(key, (this.#total.get(key) ?? 0) + time)
  }

  most(
    by: "self" | "total",
    frames: ReadonlyMap<string, CallFrame>,
    locate: (frame: CallFrame) => string,
    top: number,
  ): ProfiledFunction[] {
    return [...(by === "self" ? this.#self : this.#total)]
      .toSorted(([, a], [, b]) => b - a)
      .slice(0, top)
      .map(([key]) => {
        const frame = frames.get(key)!
        return {
          name: frame.functionName || "(anonymous)",
          at: locate(frame),
          self: (this.#self.get(key) ?? 0) / (this.#all || 1),
          total: (this.#total.get(key) ?? 0) / (this.#all || 1),
        }
      })
  }
}

/** The functions with the most time between the first and the last sample in the measured loop. */
export function summarize(
  profile: CpuProfile,
  locate: (frame: CallFrame) => string,
  top = 25,
): ProfileSummary {
  const { samples, timeDeltas } = profile
  const frames = new Map<string, CallFrame>()
  const stackOf = stackReader(profile, frames)
  const first = samples.findIndex((id) => stackOf(id).measured)
  if (first === -1) throw new Error("the profile has no sample of the measured loop")
  const last = samples.findLastIndex((id) => stackOf(id).measured)
  const tally = new Tally()
  for (let i = first; i <= last; i++)
    tally.add(stackOf(samples[i]!).keys, Math.max(0, timeDeltas[i + 1] ?? 0))
  return {
    samples: last - first + 1,
    bySelf: tally.most("self", frames, locate, top),
    byTotal: tally.most("total", frames, locate, top),
  }
}

/** The functions with the most time in each phase, over several runs of the same program. */
export function summarizePhases(
  runs: readonly PhasedRun[],
  locate: (frame: CallFrame) => string,
  top = 25,
): ProfileSummary[] {
  const frames = new Map<string, CallFrame>()
  const phases: { samples: number; readonly tally: Tally }[] = []
  for (const { profile, marks } of runs) {
    const stackOf = stackReader(profile, frames)
    for (const phase of marks.slice(1).keys()) phases[phase] ??= { samples: 0, tally: new Tally() }
    let now = profile.startTime
    let inside = 0
    for (const [i, id] of profile.samples.entries()) {
      now += profile.timeDeltas[i]!
      const phase = marks.findIndex((mark) => mark > now) - 1
      if (phase < 0) continue
      inside++
      const { tally } = phases[phase]!
      phases[phase]!.samples++
      tally.add(stackOf(id).keys, Math.max(0, profile.timeDeltas[i + 1] ?? 0))
    }
    if (inside === 0) throw new Error("the profile has no sample between the marks")
  }
  return phases.map(({ samples, tally }) => ({
    samples,
    bySelf: tally.most("self", frames, locate, top),
    byTotal: tally.most("total", frames, locate, top),
  }))
}

/** `file:line` from `root` on, in the source of a built file when its source map is next to it. */
export function locator(root: string): (frame: CallFrame) => string {
  const maps = new Map<string, SourceMap | undefined>()
  const mapOf = (url: string): SourceMap | undefined => {
    if (!maps.has(url)) {
      const path = `${fileURLToPath(url)}.map`
      maps.set(
        url,
        existsSync(path) ? new SourceMap(JSON.parse(readFileSync(path, "utf8"))) : undefined,
      )
    }
    return maps.get(url)
  }
  return ({ url, lineNumber, columnNumber }) => {
    if (url === "") return ""
    if (!url.startsWith("file:")) return `${url}:${lineNumber + 1}`
    let source = url
    let line = lineNumber
    const entry = mapOf(url)?.findEntry(lineNumber, columnNumber)
    if (entry !== undefined && "originalSource" in entry && entry.originalSource) {
      source = new URL(entry.originalSource, url).href
      line = entry.originalLine
    }
    return `${relative(root, fileURLToPath(source))}:${line + 1}`
  }
}
