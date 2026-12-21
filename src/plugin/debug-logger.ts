import { isPlaceholder } from "../builder/compiled.ts"
import { formatParams, numberedParams, safeError, safeErrorText } from "../driver/redact.ts"
import type { ParamFormat, SafeError } from "../driver/redact.ts"
import { positions, statementInfoOf } from "../driver/statement.ts"
import type { OnQueryListener, QueryEvent } from "../driver/types.ts"
import type { CompiledQuery } from "../types.ts"
import { LateValue } from "./late-bound.ts"
import type { SumakPlugin, SumakPluginSetupContext } from "./types.ts"

/**
 * Lifecycle phase of a {@link DebugLogEntry}.
 *
 * - `compile` fires from the `query:after` hook the moment sumak finishes
 *   compiling an AST to SQL (always, even when the caller never executes).
 * - `exec-start` / `exec-end` / `exec-error` are derived from the
 *   driver-level `onQuery` events sumak already emits — see
 *   {@link OnQueryListener}.
 */
export type DebugLogPhase = "compile" | "exec-start" | "exec-end" | "exec-error"

/**
 * A single record emitted to the configured {@link DebugLoggerConfig.sink}.
 */
export interface DebugLogEntry {
  readonly phase: DebugLogPhase
  readonly sql: string
  /** Each parameter as text, by {@link DebugLoggerConfig.params}; never the raw value. */
  readonly params: readonly string[]
  /** The name given to `.label()` or the run option `label`. */
  readonly label?: string
  /** Wall-clock duration of the driver call. Populated on `exec-end` / `exec-error`. */
  readonly durationMs?: number
  /** Row count returned by `driver.query` (or affected rows from `execute`). Populated on `exec-end`. */
  readonly rowCount?: number
  /**
   * What failed, without the values a database quotes in its messages. Populated on `exec-error`;
   * the thrown error itself is on the `onQuery` event.
   */
  readonly error?: SafeError
  /**
   * `true` when `slowQueryMs` is configured and the `exec-end` event
   * exceeded the threshold. Lets a sink colour or route slow queries
   * differently without re-applying the comparison itself.
   */
  readonly slow?: boolean
}

/**
 * Configuration for {@link debugLogger}.
 */
export interface DebugLoggerConfig {
  /**
   * Destination for log entries. Defaults to a human-readable
   * `console.log` formatter that prints `[PHASE] sql -- $1=<string>`,
   * with optional ANSI colour on the phase tag. What it throws or rejects
   * with goes to `onQueryError`.
   */
  sink?: (entry: DebugLogEntry) => unknown
  /**
   * How parameters are printed. `"redact"` prints types (`$1=<string>`), `"show"` prints values
   * and the message of a failed statement, and a function prints what it returns. A parameter of a
   * `.sensitive()` column prints `<redacted>` under all three. Default: `"redact"`
   */
  params?: ParamFormat
  /**
   * Returning `false` skips the entry. Use this to filter out noisy
   * health-check queries (`SELECT 1`, `BEGIN`, …) before they reach the
   * sink. Applied to every phase including `compile`.
   */
  filter?: (entry: DebugLogEntry) => boolean
  /**
   * When set, only `exec-end` events whose `durationMs >= slowQueryMs`
   * are emitted with `phase: "exec-end"` and `slow: true`. Faster
   * queries still emit `exec-start` and `compile` (so you keep a full
   * compile log), but their `exec-end` is suppressed. `exec-error` is
   * always emitted regardless of duration.
   *
   * Leave undefined to log every successful end event.
   */
  slowQueryMs?: number
  /**
   * Colourise the phase tag with ANSI codes in the default sink.
   * Defaults to `process.stdout.isTTY` (detected at plugin construction)
   * so piping output to a file doesn't pollute it with escape codes.
   * Ignored when a custom `sink` is provided.
   */
  color?: boolean
}

const ANSI = {
  reset: "[0m",
  cyan: "[36m",
  green: "[32m",
  yellow: "[33m",
  red: "[31m",
  gray: "[90m",
} as const

const PHASE_COLOR: Record<DebugLogPhase, keyof typeof ANSI> = {
  compile: "cyan",
  "exec-start": "gray",
  "exec-end": "green",
  "exec-error": "red",
}

function detectTty(): boolean {
  // `process` may be absent in browser-ish bundlers; guard accordingly.
  if (typeof process === "undefined") return false
  const stdout = (process as { stdout?: { isTTY?: boolean } }).stdout
  return Boolean(stdout?.isTTY)
}

function paintPhase(phase: DebugLogPhase, useColor: boolean, slow: boolean): string {
  const tag = slow && phase === "exec-end" ? "exec-end (slow)" : phase
  if (!useColor) return `[${tag.toUpperCase()}]`
  const colorKey = slow && phase === "exec-end" ? "yellow" : PHASE_COLOR[phase]
  return `${ANSI[colorKey]}[${tag.toUpperCase()}]${ANSI.reset}`
}

function printedParams(
  params: readonly unknown[],
  sensitive: readonly number[],
  format: ParamFormat,
): string[] {
  const unbound = new Set(
    positions(params.length).filter(
      (i) => isPlaceholder(params[i]) || params[i] instanceof LateValue,
    ),
  )
  return formatParams(params, [...sensitive, ...unbound], format).map((text, i) =>
    unbound.has(i) ? "<placeholder>" : text,
  )
}

function defaultSink(useColor: boolean): (entry: DebugLogEntry) => void {
  return (entry) => {
    const tag = paintPhase(entry.phase, useColor, entry.slow === true)
    const parts: string[] = [tag, entry.sql]
    if (entry.params.length > 0) {
      parts.push(`-- ${numberedParams(entry.params)}`)
    }
    if (entry.durationMs !== undefined) {
      parts.push(`(${entry.durationMs.toFixed(2)}ms)`)
    }
    if (entry.rowCount !== undefined) {
      parts.push(`rows=${entry.rowCount}`)
    }
    if (entry.error !== undefined) {
      parts.push(`error=${safeErrorText(entry.error)}`)
    }
    console.log(parts.join(" "))
  }
}

/**
 * Observer-style plugin that logs every compiled SQL statement (and
 * optionally every executed call) to a user-provided sink. Useful for
 * development workflows where setting up an APM tool is overkill — drop
 * the plugin in, see every query sumak emits.
 *
 * Two streams of events feed the sink:
 *
 * - **compile phase.** Hooks `query:after`, which fires once sumak has
 *   produced a {@link import("../types.ts").CompiledQuery}. Independent of
 *   whether the caller goes on to execute — useful for unit tests that
 *   only call `.toSQL()`.
 * - **execute phase.** Subscribes to the driver-level `onQuery` events
 *   sumak emits around `runQuery` / `runExecute` / `transaction`. The
 *   plugin pushes its listener into the chain via the setup-time
 *   {@link SumakPluginSetupContext.addOnQuery} entry point, so it
 *   coexists with the user's own `config.onQuery` instead of replacing
 *   it.
 *
 * ```ts
 * import { debugLogger, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   plugins: [
 *     debugLogger({
 *       filter: (entry) => !entry.sql.startsWith("SELECT 1"),
 *       slowQueryMs: 100,
 *     }),
 *   ],
 * })
 * ```
 *
 * @internal
 */
export class DebugLoggerPlugin implements SumakPlugin {
  readonly name = "debug-logger"
  private readonly sink: (entry: DebugLogEntry) => unknown
  private readonly filter?: (entry: DebugLogEntry) => boolean
  private readonly slowQueryMs?: number
  private readonly params: ParamFormat

  constructor(config: DebugLoggerConfig = {}) {
    const useColor = config.color ?? detectTty()
    this.sink = config.sink ?? defaultSink(useColor)
    this.filter = config.filter
    this.slowQueryMs = config.slowQueryMs
    this.params = config.params ?? "redact"
  }

  /** The result goes back to the caller: a rejected promise of an async sink is reported there. */
  private emit(entry: DebugLogEntry): unknown {
    return this.filter && !this.filter(entry) ? undefined : this.sink(entry)
  }

  private compiled(query: CompiledQuery): unknown {
    const info = statementInfoOf(query)
    return this.emit({
      phase: "compile",
      sql: query.sql,
      params: printedParams(
        query.params,
        info?.sensitiveParams(query.params.length) ?? [],
        this.params,
      ),
      ...(info?.label === undefined ? {} : { label: info.label }),
    })
  }

  /**
   * Build the listener that translates {@link QueryEvent}s into
   * {@link DebugLogEntry}s. Exposed as a method (not inlined into
   * `setup`) so tests can drive it directly without spinning up a full
   * Sumak + driver.
   */
  asOnQueryListener(): OnQueryListener {
    return (event: QueryEvent): unknown => {
      const slow =
        event.phase === "end" &&
        this.slowQueryMs !== undefined &&
        event.durationMs >= this.slowQueryMs
      if (event.phase === "end" && this.slowQueryMs !== undefined && !slow) return undefined
      const entry = {
        sql: event.sql,
        params: printedParams(event.params, event.sensitiveParams, this.params),
        ...(event.label === undefined ? {} : { label: event.label }),
      }
      switch (event.phase) {
        case "start":
          return this.emit({ phase: "exec-start", ...entry })
        case "end": {
          const rowCount = event.rowCount ?? event.affected
          return this.emit({
            phase: "exec-end",
            ...entry,
            durationMs: event.durationMs,
            ...(rowCount === undefined ? {} : { rowCount }),
            ...(slow ? { slow: true } : {}),
          })
        }
        case "error":
          return this.emit({
            phase: "exec-error",
            ...entry,
            durationMs: event.durationMs,
            error: safeError(event.error, this.params === "show"),
          })
      }
    }
  }

  setup(api: SumakPluginSetupContext): void {
    const listener = this.asOnQueryListener()
    // Compile phase: fires every time sumak prints an AST to SQL, even
    // when no driver is configured.
    api.hook("query:after", (ctx) => {
      api.observe(listener, () => this.compiled(ctx.query))
      // Returning undefined leaves the compiled query unchanged — the
      // plugin is observer-only.
      return undefined
    })
    // Execute phase: chain alongside the user-provided onQuery
    // listener instead of replacing it.
    api.addOnQuery(listener)
  }
}

/**
 * Factory for {@link DebugLoggerPlugin}. Use this in the `plugins`
 * array of `sumak({ ... })`.
 */
export function debugLogger(config: DebugLoggerConfig = {}): SumakPlugin {
  return new DebugLoggerPlugin(config)
}
