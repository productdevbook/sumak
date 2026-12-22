import { spawnSync } from "node:child_process"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { cpus } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { gzipSync } from "node:zlib"

import { build } from "esbuild"

import { appSource, CLIENTS, DIALECTS, isAppQuery } from "./src/apps.ts"
import type { Dialect } from "./src/apps.ts"
import type { Library } from "./src/cases.ts"
import type { ColdOutput } from "./src/cold.ts"
import type { FirstOptions, FirstOutput } from "./src/first.ts"
import type { PhasesOutput } from "./src/phases.ts"
import { locator, summarize, summarizePhases } from "./src/profile.ts"
import type { CpuProfile, PhasedRun, TimedProfile } from "./src/profile.ts"
import type { ProfiledOptions, ProfiledOutput } from "./src/profiled.ts"
import { CONTENDERS, failed, markdown } from "./src/report.ts"
import type {
  CaseProfile,
  ColdPhase,
  Contender,
  Failure,
  Report,
  Row,
  SizeRow,
} from "./src/report.ts"
import { MOST_WINDOWS, LEAST_WINDOWS } from "./src/timing.ts"
import type { WorkerOptions, WorkerOutput } from "./src/worker.ts"

const { values: options } = parseArgs({
  options: {
    /** A checkout of sumak that is built; without it there is no base column. */
    base: { type: "string" },
    /** At most this many; with 0 only the profiles are made. */
    rounds: { type: "string", default: "15" },
    /** Milliseconds each case runs before it is timed, and up to four times that while it still gets faster. */
    warm: { type: "string", default: "250" },
    /** Milliseconds of one of the five measurements of a case in a round. */
    slice: { type: "string", default: "8" },
    /** No round starts that would end after this many minutes, but one is always made. */
    minutes: { type: "string", default: "10" },
    /** Also says in which functions the head spends its time. */
    profile: { type: "boolean", default: false },
    /** Milliseconds each profile takes after the warm-up. */
    "profile-ms": { type: "string", default: "2000" },
    /** The directory for results.json, report.md and the .cpuprofile files. */
    out: { type: "string" },
    /** The file the Markdown report is appended to; without it the report is printed. */
    summary: { type: "string" },
  },
})

const root = resolve(import.meta.dirname, "..")
const work = join(root, ".bench")
const headRoot = root
const baseRoot = options.base === undefined ? undefined : realpathSync(options.base)
const out = options.out === undefined ? undefined : resolve(options.out)
const rounds = Number(options.rounds)
const minutes = Number(options.minutes)
const started = performance.now()

/** Makes rounds until there are enough or the next would end after its share of the time. */
function repeat(share: number, round: (made: number) => void): number {
  let longest = 0
  let made = 0
  while (made < rounds) {
    const began = performance.now()
    if (made > 0 && began - started + longest > minutes * 60_000 * share) break
    round(made)
    longest = Math.max(longest, performance.now() - began)
    made++
  }
  return made
}

for (const path of [headRoot, baseRoot]) {
  if (path !== undefined && !existsSync(join(path, "dist", "index.mjs")))
    throw new Error(`${path} has no dist/: run bun run build there first`)
}

const LIBRARY: Record<Contender, Library> = {
  base: "sumak",
  head: "sumak",
  kysely: "kysely",
  drizzle: "drizzle",
}
const sumakOf = (contender: Contender): string =>
  contender === "base" && baseRoot !== undefined ? baseRoot : headRoot

const BEFORE_NEW_PROCESSES = 4 / 5
const FIRST_CALLS = 100
const FIRST = [
  "select-where-eq",
  "join-2-tables",
  "insert-values",
  "prepared-select-where-eq",
  "run-1",
]
const PROFILED = [
  "select-all",
  "select-where-eq",
  "select-where-in-large",
  "join-2-tables",
  "insert-many-100",
  "prepared-select-where-eq",
  "run-1",
  "fresh-select-where-eq",
  "fresh-update-where",
]
/** What is between two marks of a marked app. */
const PHASES = [
  "reading and compiling the bundle",
  "module evaluation of the library",
  "the schema and the instance",
  "the first query",
]
/** New processes of each library that time the phases. */
const PHASE_ROUNDS = 15
/** New processes that are profiled: one has too few samples to name a function by. */
const PHASE_PROFILES = 8
/** Microseconds between two samples of a profile. */
const SAMPLING_INTERVAL = 200
const hook = pathToFileURL(join(root, "bench", "src", "use-dist.ts")).href
const script = (name: string): string => join(root, "bench", "src", name)
let contenders = CONTENDERS.filter((name) => name !== "base" || baseRoot !== undefined)
const failures: Failure[] = []

/** A base that is too old for a scenario is left out of it; anything else that throws is a failure. */
function fail(contender: Contender, name: string, message: string): void {
  if (failures.some((known) => known.contender === contender && known.name === name)) return
  failures.push({ contender, name, message })
  console.error(`${contender}, ${name}: ${message}`)
}

function node(args: readonly string[], sumak: string): string {
  const { status, stdout, stderr, error } = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, BENCH_SUMAK: sumak },
    timeout: 240_000,
  })
  if (error) throw error
  if (status !== 0) {
    console.error(stderr)
    const reason = stderr.split("\n").find((line) => /^\w*Error\b/.test(line))
    throw new Error(reason ?? `exit ${status}`)
  }
  return stdout
}

/** Every contender once, starting with another one each round. */
const turn = (round: number): Contender[] =>
  contenders.map((_, i) => contenders[(i + round) % contenders.length]!)

type Samples = Map<string, Partial<Record<Contender, number[]>>>

function add(samples: Samples, name: string, contender: Contender, value: number): void {
  const of = samples.get(name) ?? {}
  samples.set(name, of)
  ;(of[contender] ??= []).push(value)
}

/** Only what every round has a time for can be compared round by round. */
const complete = (
  of: Partial<Record<Contender, number[]>>,
  made: number,
): Partial<Record<Contender, number[]>> =>
  Object.fromEntries(Object.entries(of).filter(([, times]) => times?.length === made))

interface Measured {
  readonly cases: WorkerOutput["cases"]
  readonly samples: Samples
  readonly unsettled: Samples
  readonly made: number
}

function measureCases(): Measured {
  const samples: Samples = new Map()
  const unsettled: Samples = new Map()
  let cases: WorkerOutput["cases"] = []
  const made = repeat(BEFORE_NEW_PROCESSES, (made) => {
    for (const contender of turn(made)) {
      const asked: WorkerOptions = {
        library: LIBRARY[contender],
        first: made * 7,
        warmMs: Number(options.warm),
        sliceMs: Number(options.slice),
      }
      let output: WorkerOutput
      try {
        output = JSON.parse(
          node(
            ["--expose-gc", "--import", hook, script("worker.ts"), JSON.stringify(asked)],
            sumakOf(contender),
          ),
        ) as WorkerOutput
      } catch (error) {
        fail(contender, "every scenario", (error as Error).message)
        contenders = contenders.filter((name) => name !== contender)
        continue
      }
      cases = output.cases
      for (const [name, message] of Object.entries(output.failures)) fail(contender, name, message)
      for (const [name, time] of Object.entries(output.times)) add(samples, name, contender, time)
      for (const name of output.unsettled) add(unsettled, name, contender, made)
    }
    console.error(`round ${made + 1} of at most ${rounds}`)
  })
  return { cases, samples, unsettled, made }
}

interface App {
  readonly contender: Contender
  readonly dialect: Dialect
  readonly source: string
  readonly bundle: string
}

async function buildApps(): Promise<{ apps: App[]; sizes: SizeRow[] }> {
  const apps: App[] = []
  const sizes: SizeRow[] = []
  for (const dialect of DIALECTS) {
    const gzip: Partial<Record<Contender, number>> = {}
    const minified: Partial<Record<Contender, number>> = {}
    for (const contender of contenders) {
      const source = join(work, `${contender}-${dialect}.mjs`)
      const bundle = join(work, `${contender}-${dialect}.bundle.mjs`)
      writeFileSync(source, appSource(LIBRARY[contender], dialect, sumakOf(contender)))
      try {
        const result = await build({
          entryPoints: [source],
          bundle: true,
          format: "esm",
          platform: "node",
          minify: true,
          external: CLIENTS,
          write: false,
          logLevel: "silent",
        })
        const { contents } = result.outputFiles[0]!
        writeFileSync(bundle, contents)
        minified[contender] = contents.length
        gzip[contender] = gzipSync(contents, { level: 9 }).length
        apps.push({ contender, dialect, source, bundle })
      } catch (error) {
        fail(contender, `app-${dialect}`, (error as Error).message)
      }
    }
    sizes.push({ dialect, gzip, minified })
  }
  return { apps, sizes }
}

interface Starts {
  readonly first: Samples
  readonly cold: Samples
  readonly made: number
}

/** What a new process meets: the first calls of a case, and the import and first query of an app. */
function measureStarts(apps: readonly App[]): Starts {
  const first: Samples = new Map()
  const cold: Samples = new Map()
  const made = repeat(1, (made) => {
    for (const name of FIRST) {
      const row = `first-${FIRST_CALLS}-${name}`
      for (const contender of turn(made)) {
        const asked: FirstOptions = { library: LIBRARY[contender], name, calls: FIRST_CALLS }
        try {
          const { time } = JSON.parse(
            node(["--import", hook, script("first.ts"), JSON.stringify(asked)], sumakOf(contender)),
          ) as FirstOutput
          add(first, row, contender, time)
        } catch (error) {
          fail(contender, row, (error as Error).message)
        }
      }
    }
    for (const dialect of DIALECTS) {
      for (const form of ["source", "bundle"] as const) {
        const name = form === "source" ? `cold-${dialect}` : `cold-${dialect}-bundled`
        for (const contender of turn(made)) {
          const app = apps.find((a) => a.contender === contender && a.dialect === dialect)
          if (app === undefined) continue
          try {
            const { ms, query } = JSON.parse(
              node([script("cold.ts"), dialect, pathToFileURL(app[form]).href], sumakOf(contender)),
            ) as ColdOutput
            if (!isAppQuery(query)) throw new Error(`the app printed ${JSON.stringify(query)}`)
            add(cold, name, contender, ms)
          } catch (error) {
            fail(contender, name, (error as Error).message)
          }
        }
      }
    }
    console.error(`round ${made + 1} of at most ${rounds} with new processes`)
  })
  return { first, cold, made }
}

function profileCases(dir: string): CaseProfile[] {
  const profiles: CaseProfile[] = []
  const locate = locator(realpathSync(headRoot))
  for (const name of PROFILED) {
    const file = `${name}.cpuprofile`
    const ms = Number(options["profile-ms"])
    const asked: ProfiledOptions = { name, warmMs: Number(options.warm), ms }
    try {
      const { calls } = JSON.parse(
        node(
          [
            "--expose-gc",
            "--cpu-prof",
            `--cpu-prof-dir=${dir}`,
            `--cpu-prof-name=${file}`,
            `--cpu-prof-interval=${SAMPLING_INTERVAL}`,
            "--import",
            hook,
            script("profiled.ts"),
            JSON.stringify(asked),
          ],
          headRoot,
        ),
      ) as ProfiledOutput
      const profile = JSON.parse(readFileSync(join(dir, file), "utf8")) as CpuProfile
      profiles.push({ name, calls, ...summarize(profile, locate) })
    } catch (error) {
      fail("head", `profile of ${name}`, (error as Error).message)
    }
    console.error(`profile of ${name}`)
  }
  return profiles
}

async function profileColdStart(dir: string): Promise<ColdPhase[]> {
  const bundle = async (contender: Contender, names: boolean): Promise<string> => {
    const entry = join(work, `${contender}-phases.mjs`)
    const outfile = join(work, `${contender}-phases${names ? ".names" : ""}.bundle.mjs`)
    writeFileSync(entry, appSource(LIBRARY[contender], "pg", sumakOf(contender), true))
    await build({
      entryPoints: [entry],
      bundle: true,
      format: "esm",
      platform: "node",
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: !names,
      sourcemap: names ? "external" : false,
      banner: { js: "globalThis.coldMark();" },
      external: CLIENTS,
      outfile,
      logLevel: "silent",
    })
    return pathToFileURL(outfile).href
  }
  const start = (contender: Contender, app: string, ...more: string[]): readonly number[] => {
    const { marks, query } = JSON.parse(
      node([script("phases.ts"), app, ...more], sumakOf(contender)),
    ) as PhasesOutput
    if (!isAppQuery(query)) throw new Error(`the app printed ${JSON.stringify(query)}`)
    if (marks.length !== PHASES.length + 1) throw new Error(`the app made ${marks.length} marks`)
    return marks
  }

  const ms = PHASES.map((): Partial<Record<Contender, number[]>> => ({}))
  const apps = new Map<Contender, string>()
  for (const contender of contenders) {
    try {
      apps.set(contender, await bundle(contender, false))
    } catch (error) {
      fail(contender, "phases of cold-pg-bundled", (error as Error).message)
    }
  }
  for (let round = 0; round < PHASE_ROUNDS; round++) {
    for (const contender of turn(round)) {
      const app = apps.get(contender)
      if (app === undefined) continue
      try {
        const marks = start(contender, app)
        for (const [i, times] of ms.entries())
          (times[contender] ??= []).push((marks[i + 1]! - marks[i]!) / 1000)
      } catch (error) {
        apps.delete(contender)
        for (const times of ms) delete times[contender]
        fail(contender, "phases of cold-pg-bundled", (error as Error).message)
      }
    }
  }
  try {
    const app = await bundle("head", true)
    const runs = Array.from({ length: PHASE_PROFILES }, (_, i): PhasedRun => {
      const file = join(dir, `cold-pg-bundled-${i + 1}.cpuprofile`)
      const marks = start("head", app, file)
      return { marks, profile: JSON.parse(readFileSync(file, "utf8")) as TimedProfile }
    })
    const summaries = summarizePhases(runs, locator(realpathSync(headRoot)))
    console.error("profile of cold-pg-bundled")
    return PHASES.map((name, i) => ({ name, ms: ms[i]!, ...summaries[i]! }))
  } catch (error) {
    fail("head", "profile of cold-pg-bundled", (error as Error).message)
    return []
  }
}

const commit = (dir: string): string =>
  spawnSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim()

const installed = (name: string): string =>
  (
    JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")) as {
      version: string
    }
  ).version

rmSync(work, { recursive: true, force: true })
mkdirSync(work)
if (out !== undefined) mkdirSync(out, { recursive: true })
let report: Report
try {
  const measured = measureCases()
  const { apps, sizes } = rounds > 0 ? await buildApps() : { apps: [], sizes: [] }
  const starts = measureStarts(apps)
  const rows: Row[] = []
  for (const { name, group, note } of measured.cases) {
    const samples = complete(measured.samples.get(name) ?? {}, measured.made)
    rows.push({ name, group, unit: "ns", samples, ...(note === undefined ? {} : { note }) })
  }
  for (const [name, samples] of starts.first)
    rows.push({ name, group: "first", unit: "ns", samples: complete(samples, starts.made) })
  for (const [name, samples] of starts.cold)
    rows.push({ name, group: "cold", unit: "ms", samples: complete(samples, starts.made) })
  const unsettled = [...measured.unsettled].flatMap(([name, of]) =>
    Object.entries(of).map(([contender, seen]) => ({
      contender: contender as Contender,
      name,
      rounds: seen?.length ?? 0,
    })),
  )
  report = {
    node: process.version,
    cpu: cpus()[0]?.model.trim() ?? "unknown",
    rounds: measured.made,
    startRounds: starts.made,
    warmMs: [Number(options.warm), (Number(options.warm) / LEAST_WINDOWS) * MOST_WINDOWS],
    versions: {
      ...(baseRoot === undefined ? {} : { base: commit(baseRoot) }),
      head: commit(headRoot),
      kysely: installed("kysely"),
      drizzle: installed("drizzle-orm"),
    },
    rows,
    unsettled,
    sizes,
    profiles: options.profile ? profileCases(out ?? work) : [],
    coldPhases: options.profile ? await profileColdStart(out ?? work) : [],
    failures,
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

const text = markdown(report)
if (out !== undefined) {
  writeFileSync(join(out, "results.json"), JSON.stringify(report, null, 2) + "\n")
  writeFileSync(join(out, "report.md"), text)
}
if (options.summary === undefined) console.log(text)
else appendFileSync(options.summary, text)
if (failed(report)) process.exitCode = 1
