import type { Dialect } from "./apps.ts"
import type { Group } from "./cases.ts"
import type { ProfiledFunction, ProfileSummary } from "./profile.ts"

/** `base` and `head` are sumak of the two commits. */
export type Contender = "base" | "head" | "kysely" | "drizzle"

export const CONTENDERS: readonly Contender[] = ["base", "head", "kysely", "drizzle"]

export interface Row {
  readonly name: string
  readonly group: Group | "first" | "cold"
  readonly unit: "ns" | "ms"
  readonly note?: string
  /** One time per round, in the order of the rounds. */
  readonly samples: Partial<Record<Contender, readonly number[]>>
}

export interface SizeRow {
  readonly dialect: Dialect
  readonly gzip: Partial<Record<Contender, number>>
  readonly minified: Partial<Record<Contender, number>>
}

export interface Failure {
  readonly contender: Contender
  readonly name: string
  readonly message: string
}

/** A scenario that still got faster when its warm-up ended, and in how many rounds. */
export interface Unsettled {
  readonly contender: Contender
  readonly name: string
  readonly rounds: number
}

export interface CaseProfile extends ProfileSummary {
  readonly name: string
  readonly calls: number
}

export interface ColdPhase extends ProfileSummary {
  readonly name: string
  /** Milliseconds in each process, without the profiler. */
  readonly ms: Partial<Record<Contender, readonly number[]>>
}

export interface Report {
  readonly node: string
  readonly cpu: string
  readonly rounds: number
  /** Rounds of the first calls and the cold starts. */
  readonly startRounds: number
  /** The shortest and the longest warm-up of a scenario. */
  readonly warmMs: readonly [number, number]
  readonly versions: Partial<Record<Contender, string>>
  readonly rows: readonly Row[]
  readonly unsettled: readonly Unsettled[]
  readonly sizes: readonly SizeRow[]
  readonly profiles: readonly CaseProfile[]
  /** The cold start of the bundled app of PostgreSQL. */
  readonly coldPhases?: readonly ColdPhase[]
  readonly failures: readonly Failure[]
}

/** A difference below this is noise whatever the rounds say: where V8 puts code moves a time that much. */
export const NOISE_FLOOR = 0.03

function quantile(sorted: readonly number[], at: number): number {
  const position = (sorted.length - 1) * at
  const below = Math.floor(position)
  const low = sorted[below]!
  return low + ((sorted[below + 1] ?? low) - low) * (position - below)
}

const ascending = (values: readonly number[]): number[] => values.toSorted((a, b) => a - b)

export const median = (values: readonly number[]): number => quantile(ascending(values), 0.5)

/** Half of the distance between the quartiles, as a share of the median. */
export function spread(values: readonly number[]): number {
  const sorted = ascending(values)
  return (quantile(sorted, 0.75) - quantile(sorted, 0.25)) / 2 / quantile(sorted, 0.5)
}

/**
 * The interval that holds the true median with at least 95 % confidence, from the ranks of the
 * values alone. With fewer than six values it is the whole range.
 */
export function medianInterval(values: readonly number[]): readonly [number, number] {
  const sorted = ascending(values)
  const n = sorted.length
  let term = 0.5 ** n
  let tail = term
  let rank = 0
  while (rank + 1 < n / 2) {
    term *= (n - rank) / (rank + 1)
    if (tail + term > 0.025) break
    tail += term
    rank++
  }
  return [sorted[rank]!, sorted[n - 1 - rank]!]
}

export interface Comparison {
  /** The time of the first divided by the time of the second: below 1 the first is faster. */
  readonly ratio: number
  readonly noise: boolean
}

/** Compares round by round, so that a slow minute of the machine hits both sides. */
export function compare(first: readonly number[], second: readonly number[]): Comparison {
  if (first.length !== second.length || first.length === 0)
    throw new Error(`cannot pair ${first.length} rounds with ${second.length}`)
  const ratios = first.map((value, round) => value / second[round]!)
  const ratio = median(ratios)
  const [low, high] = medianInterval(ratios)
  return { ratio, noise: Math.abs(ratio - 1) < NOISE_FLOOR || (low <= 1 && high >= 1) }
}

const LIBRARY: Record<Contender, string> = {
  base: "sumak (base)",
  head: "sumak",
  kysely: "kysely",
  drizzle: "drizzle",
}

/** The fastest of the three libraries, and those whose distance to it is within noise. */
export function winners({ samples }: Row): Contender[] {
  const measured = CONTENDERS.filter((name) => name !== "base" && samples[name] !== undefined)
  const [best, ...others] = measured.toSorted((a, b) => median(samples[a]!) - median(samples[b]!))
  if (best === undefined) return []
  return [best, ...others.filter((name) => compare(samples[best]!, samples[name]!).noise)]
}

function time(value: number, unit: Row["unit"]): string {
  if (unit === "ms") return value.toFixed(value < 10 ? 2 : 1)
  return value < 100 ? value.toFixed(1) : Math.round(value).toLocaleString("en-US")
}

function timeCell({ samples, unit }: Row, name: Contender): string {
  const values = samples[name]
  if (values === undefined) return "—"
  return `${time(median(values), unit)} ±${Math.round(spread(values) * 100)} %`
}

function ratioCell({ samples }: Row, other: Contender): string {
  const head = samples.head
  const values = samples[other]
  if (head === undefined || values === undefined) return "—"
  const { ratio, noise } = compare(head, values)
  return noise ? `≈ ${ratio.toFixed(2)}×` : `${ratio.toFixed(2)}×`
}

const table = (head: readonly string[], rows: readonly (readonly string[])[]): string =>
  [head, head.map((_, i) => (i === 0 ? "---" : "---:")), ...rows]
    .map((cells) => `| ${cells.join(" | ")} |`)
    .join("\n")

const GROUPS: Record<Row["group"], { title: string; text: string }> = {
  compile: {
    title: "Building and printing a statement",
    text: "Every call builds the query with the library's builder. The structure of the statement is the same every time, and sumak keeps the text of most structures once it has seen them twice, so it prints those only in the first two calls; kysely and drizzle print it in every call.",
  },
  fresh: {
    title: "Building and printing a statement for the first time",
    text: "Every call builds a statement with another output name than any before it, so no library can have kept its text. It is what the first call of each statement costs, and every call of a program that makes up the structure of its statements.",
  },
  prepared: {
    title: "A statement compiled once",
    text: "Every call puts its values into a finished statement: `.toCompiled()` of sumak, a compiled query of kysely whose values the caller lists, `.prepare()` of drizzle. kysely checks and encodes none of them, and passes a `Date` on as it is.",
  },
  run: {
    title: "A whole call that returns rows",
    text: "From the call to the decoded rows, through each library's own node-postgres adapter and a pool that answers with 1, 100 or 1,000 rows. All three return the same values. kysely decodes nothing, so its `bigint` comes from a type parser of the pool. drizzle has `jit: true` in the prepared ones, where it generates its row function once.",
  },
  first: {
    title: "The first 100 calls",
    text: "The mean of the first 100 calls in a new process, before V8 has optimised the code: what a server or a function meets after a start. The import and the set-up of the instance are not in it.",
  },
  cold: {
    title: "Cold start",
    text: "The import of a minimal app and its first query in a new process, after Node.js and the database client are loaded. `bundled` is the same app as one minified file.",
  },
}

function groupSection(group: Row["group"], rows: readonly Row[]): string[] {
  if (rows.length === 0) return []
  const { title, text } = GROUPS[group]
  const unit = rows[0]!.unit
  const notes = rows.filter((row) => row.note !== undefined)
  return [
    `### ${title}`,
    `${text} Times are ${unit === "ns" ? "nanoseconds per call" : "milliseconds"}.`,
    table(
      [
        "scenario",
        "sumak (base)",
        "sumak (head)",
        "kysely",
        "drizzle",
        "head / base",
        "head / kysely",
        "head / drizzle",
        "fastest",
      ],
      rows.map((row) => [
        `\`${row.name}\``,
        ...CONTENDERS.map((name) => timeCell(row, name)),
        ratioCell(row, "base"),
        ratioCell(row, "kysely"),
        ratioCell(row, "drizzle"),
        winners(row)
          .map((name) => LIBRARY[name])
          .join(" ≈ ") || "—",
      ]),
    ),
    ...(notes.length === 0
      ? []
      : [notes.map(({ name, note }) => `- \`${name}\`: ${note}`).join("\n")]),
  ]
}

function sizeSection(sizes: readonly SizeRow[]): string[] {
  if (sizes.length === 0) return []
  const cell = ({ gzip, minified }: SizeRow, name: Contender): string => {
    const [small, large] = [gzip[name], minified[name]]
    if (small === undefined || large === undefined) return "—"
    return `${(small / 1000).toFixed(1)} (${(large / 1000).toFixed(1)})`
  }
  return [
    "### Size of a minimal app",
    "One table, one select and the adapter for a database client, bundled and minified with esbuild: kB after gzip, and before it in brackets. The client itself is in none of them.",
    table(
      ["dialect", ...CONTENDERS.map((name) => (name === "head" ? "sumak (head)" : LIBRARY[name]))],
      sizes.map((row) => [`\`${row.dialect}\``, ...CONTENDERS.map((name) => cell(row, name))]),
    ),
  ]
}

const percent = (share: number): string => `${(share * 100).toFixed(1)} %`

function functionTable(by: "self" | "total", functions: readonly ProfiledFunction[]): string {
  return table(
    [`most ${by} time`, "where", "self", "total"],
    functions.map(({ name, at, self, total }) => [
      `\`${name.replaceAll("|", "\\|")}\``,
      at === "" ? "—" : `\`${at}\``,
      percent(self),
      percent(total),
    ]),
  )
}

function profileSection(profiles: readonly CaseProfile[]): string[] {
  if (profiles.length === 0) return []
  return [
    "### Where sumak (head) spends its time",
    "Each scenario after its warm-up, under `node --cpu-prof`: the 25 functions with the most time of their own, and the 25 with the most time together with what they call. The files `*.cpuprofile` in the artifact open in the developer tools of Chrome.",
    ...profiles.flatMap(({ name, calls, samples, bySelf, byTotal }) => [
      `<details><summary><code>${name}</code>: ${calls.toLocaleString("en-US")} calls, ${samples.toLocaleString("en-US")} samples</summary>`,
      functionTable("self", bySelf),
      functionTable("total", byTotal),
      "</details>",
    ]),
  ]
}

function coldSection(phases: readonly ColdPhase[]): string[] {
  if (phases.length === 0) return []
  const sum = (contender: Contender): number =>
    phases.reduce((all, { ms }) => all + median(ms[contender]!), 0)
  const cell = ({ ms }: ColdPhase, contender: Contender): string => {
    const values = ms[contender]
    if (values === undefined) return "—"
    return `${median(values).toFixed(2)} (${Math.round((median(values) / sum(contender)) * 100)} %)`
  }
  return [
    "### Where a cold start goes",
    "The bundled app of PostgreSQL in a new process, in four phases: the median milliseconds without a profiler, and the share of the start. V8 compiles most functions at their first call, so that time is in the phase that calls them.",
    table(
      ["phase", ...CONTENDERS.map((name) => (name === "head" ? "sumak (head)" : LIBRARY[name]))],
      phases.map((phase) => [phase.name, ...CONTENDERS.map((name) => cell(phase, name))]),
    ),
    "The functions of sumak (head) in each phase, from profiles of the same bundle with its names kept. The shares are of the phase. The files `cold-pg-bundled-*.cpuprofile` are in the artifact.",
    ...phases.flatMap(({ name, samples, bySelf, byTotal }) => [
      `<details><summary>${name}: ${samples.toLocaleString("en-US")} samples</summary>`,
      functionTable("self", bySelf),
      functionTable("total", byTotal),
      "</details>",
    ]),
  ]
}

/** What got faster to the end of the warm-up in at least half of the rounds. */
function unsettledLine({ rounds, unsettled, warmMs }: Report): string[] {
  const often = unsettled.filter((case_) => case_.rounds * 2 >= rounds)
  if (often.length === 0) return []
  const by = CONTENDERS.flatMap((contender) => {
    const names = often.filter((case_) => case_.contender === contender)
    if (names.length === 0) return []
    return [`${LIBRARY[contender]} ${names.map(({ name }) => `\`${name}\``).join(", ")}`]
  })
  return [
    `- Still getting faster after ${warmMs[1]} ms of warm-up, so a long-lived process may run it faster than this table says: ${by.join("; ")}.`,
  ]
}

function headline(rows: readonly Row[]): string[] {
  const lines: string[] = []
  const comparable = rows.filter(({ samples }) => samples.head && samples.base)
  if (comparable.length > 0) {
    const slower: string[] = []
    let faster = 0
    for (const { name, samples } of comparable) {
      const { ratio, noise } = compare(samples.head!, samples.base!)
      if (noise) continue
      if (ratio < 1) faster++
      else slower.push(`\`${name}\` ${ratio.toFixed(2)}×`)
    }
    const same = comparable.length - faster - slower.length
    lines.push(
      `- Head against base: ${faster} faster, ${slower.length} slower, ${same} within noise.` +
        (slower.length > 0 ? ` Slower: ${slower.join(", ")}.` : ""),
    )
  }
  const ranked = rows.map(winners).filter((names) => names.length > 0)
  if (ranked.length > 0) {
    const alone = (name: Contender) =>
      ranked.filter((names) => names.length === 1 && names[0] === name).length
    lines.push(
      `- Fastest of ${ranked.length} scenarios: sumak ${alone("head")}, kysely ${alone("kysely")}, drizzle ${alone("drizzle")}; ${ranked.filter((names) => names.length > 1).length} are within noise.`,
    )
  }
  return lines
}

export function markdown(report: Report): string {
  const { versions, rows, sizes, profiles, coldPhases = [], failures } = report
  const group = (name: Row["group"]) =>
    groupSection(
      name,
      rows.filter((row) => row.group === name),
    )
  const parts = [
    "## Benchmark",
    `sumak ${versions.head ?? "—"} against ${versions.base ?? "no base"}, kysely ${versions.kysely}, drizzle-orm ${versions.drizzle}. Node.js ${report.node} on ${report.cpu}; ${report.rounds} rounds, ${report.startRounds} of first calls and cold starts, a new process for each library in each. A scenario is warmed up for ${report.warmMs[0]} ms or more, until its time per call stops falling.`,
    [
      ...headline(rows),
      ...unsettledLine(report),
      `- A time is the median of the rounds; ± is half the distance between the quartiles. A ratio below 1 means that sumak of the head is faster.`,
      `- ≈ marks a difference within noise: below ${NOISE_FLOOR * 100} %, or the 95 % interval of the ratio over the rounds includes 1 (below six rounds: the range of all).`,
    ].join("\n"),
    ...(failures.length === 0
      ? []
      : [
          "### Not measured",
          failures
            .map(({ contender, name, message }) => {
              const [line] = message.replaceAll("`", "'").split("\n")
              return `- ${contender}, \`${name}\`: \`${line}\``
            })
            .join("\n"),
        ]),
    ...group("compile"),
    ...group("fresh"),
    ...group("prepared"),
    ...group("run"),
    ...group("first"),
    ...group("cold"),
    ...coldSection(coldPhases),
    ...sizeSection(sizes),
    ...profileSection(profiles),
  ]
  return parts.join("\n\n") + "\n"
}

/** Whether the run failed. A base that cannot run a scenario of the head is no failure of the head. */
export const failed = ({ failures }: Pick<Report, "failures">): boolean =>
  failures.some(({ contender }) => contender !== "base")
