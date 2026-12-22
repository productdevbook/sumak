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

import { appSource, CLIENTS, DIALECTS } from "./src/apps.ts"
import type { Dialect } from "./src/apps.ts"
import type { Library } from "./src/cases.ts"
import type { ColdOutput } from "./src/cold.ts"
import { CONTENDERS, failed, markdown } from "./src/report.ts"
import type { Contender, Failure, Report, Row, SizeRow } from "./src/report.ts"
import type { WorkerOptions, WorkerOutput } from "./src/worker.ts"

const { values: options } = parseArgs({
  options: {
    /** A checkout of sumak that is built; without it there is no base column. */
    base: { type: "string" },
    rounds: { type: "string", default: "15" },
    /** Milliseconds each case runs before it is timed. */
    warm: { type: "string", default: "20" },
    /** Milliseconds of one of the five measurements of a case in a round. */
    slice: { type: "string", default: "8" },
    /** No round starts after this many minutes, but at least one is made. */
    minutes: { type: "string", default: "9" },
    /** The file for the results as JSON. */
    out: { type: "string" },
    /** The file the Markdown report is appended to; without it the report is printed. */
    summary: { type: "string" },
  },
})

const root = resolve(import.meta.dirname, "..")
const work = join(root, ".bench")
const headRoot = root
const baseRoot = options.base === undefined ? undefined : realpathSync(options.base)
const rounds = Number(options.rounds)
const minutes = Number(options.minutes)
const started = performance.now()
const late = (share: number): boolean => performance.now() - started > minutes * 60_000 * share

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

const BEFORE_COLD_STARTS = 2 / 3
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
    timeout: 120_000,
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

function measureCases(): { cases: WorkerOutput["cases"]; samples: Samples; made: number } {
  const samples: Samples = new Map()
  let cases: WorkerOutput["cases"] = []
  const hook = pathToFileURL(join(root, "bench", "src", "use-dist.ts")).href
  const worker = join(root, "bench", "src", "worker.ts")
  let made = 0
  while (made < rounds && (made === 0 || !late(BEFORE_COLD_STARTS))) {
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
            ["--expose-gc", "--import", hook, worker, JSON.stringify(asked)],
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
    }
    made++
    console.error(`round ${made} of ${rounds}`)
  }
  return { cases, samples, made }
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

function measureColdStarts(apps: readonly App[]): { samples: Samples; made: number } {
  const samples: Samples = new Map()
  const script = join(root, "bench", "src", "cold.ts")
  let made = 0
  while (made < rounds && (made === 0 || !late(1))) {
    for (const dialect of DIALECTS) {
      for (const form of ["source", "bundle"] as const) {
        const name = form === "source" ? `cold-${dialect}` : `cold-${dialect}-bundled`
        for (const contender of turn(made)) {
          const app = apps.find((a) => a.contender === contender && a.dialect === dialect)
          if (app === undefined) continue
          try {
            const { ms, query } = JSON.parse(
              node([script, dialect, pathToFileURL(app[form]).href], sumakOf(contender)),
            ) as ColdOutput
            if (!/users/.test(query.sql) || query.params[0] !== 1)
              throw new Error(`the app printed ${JSON.stringify(query)}`)
            add(samples, name, contender, ms)
          } catch (error) {
            fail(contender, name, (error as Error).message)
          }
        }
      }
    }
    made++
    console.error(`cold start round ${made} of ${rounds}`)
  }
  return { samples, made }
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
let report: Report
try {
  const measured = measureCases()
  const { apps, sizes } = await buildApps()
  const cold = measureColdStarts(apps)
  const rows: Row[] = []
  for (const { name, group, note } of measured.cases) {
    const samples = complete(measured.samples.get(name) ?? {}, measured.made)
    rows.push({ name, group, unit: "ns", samples, ...(note === undefined ? {} : { note }) })
  }
  for (const [name, samples] of cold.samples)
    rows.push({ name, group: "cold", unit: "ms", samples: complete(samples, cold.made) })
  report = {
    node: process.version,
    cpu: cpus()[0]?.model.trim() ?? "unknown",
    rounds: measured.made,
    coldRounds: cold.made,
    versions: {
      ...(baseRoot === undefined ? {} : { base: commit(baseRoot) }),
      head: commit(headRoot),
      kysely: installed("kysely"),
      drizzle: installed("drizzle-orm"),
    },
    rows,
    sizes,
    failures,
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (options.out !== undefined) writeFileSync(options.out, JSON.stringify(report, null, 2) + "\n")
if (options.summary === undefined) console.log(markdown(report))
else appendFileSync(options.summary, markdown(report))
if (failed(report)) process.exitCode = 1
