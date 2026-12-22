import { createHash } from "node:crypto"
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename } from "node:path"

import { EngineSetupError } from "./engine.ts"
import type {
  DeclaredType,
  EngineReport,
  ReportedType,
  SqlDialectModule,
  SqlEngine,
} from "./engine.ts"
import type { ParsedFile } from "./parse.ts"
import { SqlFileProblem } from "./problem.ts"

const VERSION = 1

/** What the server said, without the statement: that is always taken from the file. */
type CachedReport = Omit<EngineReport, "sql" | "bind">

interface CacheContent {
  readonly version: number
  readonly statements: Record<string, CachedReport>
  readonly columns: Record<string, ReportedType>
}

const hash = (...parts: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex")

const sorted = <T>(record: Readonly<Record<string, T>>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)))

/** The file that keeps what the describe server said, so that a machine without one can check. */
export class SqlCache {
  readonly file: string

  constructor(file: string) {
    this.file = file
    this.#read()
  }

  /** Changes with the content. */
  get digest(): string {
    return hash(existsSync(this.file) ? readFileSync(this.file, "utf8") : "")
  }

  statement(key: string): CachedReport | undefined {
    const { statements } = this.#read()
    return Object.hasOwn(statements, key) ? statements[key] : undefined
  }

  column(key: string): ReportedType | undefined {
    const { columns } = this.#read()
    return Object.hasOwn(columns, key) ? columns[key] : undefined
  }

  keep(added: Partial<Pick<CacheContent, "statements" | "columns">>): void {
    const known = this.#read()
    const content: CacheContent = {
      version: VERSION,
      statements: sorted({ ...known.statements, ...added.statements }),
      columns: sorted({ ...known.columns, ...added.columns }),
    }
    // Another process may read it at any time.
    const written = `${this.file}.${process.pid}`
    writeFileSync(written, `${JSON.stringify(content, null, 2)}\n`)
    renameSync(written, this.file)
  }

  #read(): CacheContent {
    const empty: CacheContent = { version: VERSION, statements: {}, columns: {} }
    if (!existsSync(this.file)) return empty
    let content: Partial<CacheContent> | null
    try {
      content = JSON.parse(readFileSync(this.file, "utf8")) as Partial<CacheContent> | null
    } catch {
      content = null
    }
    if (typeof content?.statements !== "object" || typeof content.columns !== "object") {
      throw new EngineSetupError(
        "cache",
        `${this.file} is not a cache sumak wrote; delete it and describe the files again`,
      )
    }
    return content.version === VERSION ? { ...empty, ...content } : empty
  }
}

const IDLE_MILLISECONDS = 1000

/**
 * Describes from the cache and asks the server only for what is not in it. The connection is made
 * for the first such statement and closed soon after the last one, so it keeps no process alive.
 */
export class CachedEngine implements SqlEngine {
  /** No server is asked for its version: the same cache must fit on a machine without one. */
  readonly version = "server"
  readonly #cache: SqlCache
  readonly #id: string
  readonly #render: NonNullable<SqlDialectModule["server"]>["render"]
  readonly #variable: string
  readonly #open: (() => Promise<SqlEngine>) | undefined
  #engine: Promise<SqlEngine> | undefined
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(parts: {
    readonly cache: SqlCache
    readonly id: string
    readonly render: NonNullable<SqlDialectModule["server"]>["render"]
    /** The environment variable that names the server. */
    readonly variable: string
    /** `undefined` when the variable is not set. */
    readonly open: (() => Promise<SqlEngine>) | undefined
  }) {
    this.#cache = parts.cache
    this.#id = parts.id
    this.#render = parts.render
    this.#variable = parts.variable
    this.#open = parts.open
  }

  async describe(
    file: ParsedFile,
    declared: ReadonlyMap<string, DeclaredType>,
  ): Promise<EngineReport> {
    const text = this.#render(file)
    const key = hash(this.#id, file.text.replaceAll("\r\n", "\n"))
    const known = this.#cache.statement(key)
    if (known !== undefined) return { ...known, ...text }
    if (this.#open === undefined) {
      throw new SqlFileProblem(
        `this statement is not in ${basename(this.#cache.file)}; set ${this.#variable} to the URL of a server that can describe it`,
        file.tokens[0]!,
      )
    }
    const report = await this.#ask((engine) => engine.describe(file, declared))
    const { sql: _sql, bind: _bind, ...said } = report
    this.#cache.keep({ statements: { [key]: said } })
    return report
  }

  async typeOfColumn(table: string, column: string): Promise<ReportedType> {
    const key = hash(this.#id, table, column)
    const known = this.#cache.column(key)
    if (known !== undefined) return known
    // Without a server the header line is believed: it was checked when the statement was described.
    if (this.#open === undefined) return { name: "", type: undefined, array: false }
    const type = await this.#ask((engine) => engine.typeOfColumn(table, column))
    this.#cache.keep({ columns: { [key]: type } })
    return type
  }

  async close(): Promise<void> {
    clearTimeout(this.#timer)
    const engine = this.#engine
    this.#engine = undefined
    await engine?.then(
      (opened) => opened.close(),
      () => {},
    )
  }

  async #ask<T>(run: (engine: SqlEngine) => Promise<T>): Promise<T> {
    clearTimeout(this.#timer)
    this.#engine ??= this.#open!()
    let engine: SqlEngine
    try {
      engine = await this.#engine
    } catch (error) {
      this.#engine = undefined
      if (error instanceof EngineSetupError) throw error
      const reason = error instanceof Error ? error.message : String(error)
      throw new EngineSetupError(
        "url",
        `the server ${this.#variable} names does not answer: ${reason}`,
      )
    }
    try {
      return await run(engine)
    } finally {
      clearTimeout(this.#timer)
      this.#timer = setTimeout(() => void this.close(), IDLE_MILLISECONDS)
    }
  }
}
