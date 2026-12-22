// ═══════════════════════════════════════════════════════════════════════════
//  sumak/otel — OpenTelemetry bridge
//
//  Turns `SumakConfig.onQuery` events into OTel spans. No peer dependency
//  on `@opentelemetry/api` at build time; callers pass a `Tracer` at
//  install time. The trace module's public API is narrow (getSpanContext,
//  startSpan, end) so the structural shim here stays small and honest.
// ═══════════════════════════════════════════════════════════════════════════

import type { Engine } from "./dialect/types.ts"
import { formatParams, nativeCodeOf, safeError, safeErrorText } from "./driver/redact.ts"
import type { ParamFormat } from "./driver/redact.ts"
import type { OnQueryListener, QueryEvent, QueryOperation } from "./driver/types.ts"

/**
 * Structural shim for the subset of `@opentelemetry/api` that sumak
 * speaks to. Drop in the real `@opentelemetry/api`'s `Tracer` and it
 * just works — this interface is the common subset.
 *
 * @experimental
 */
export interface OtelTracer {
  startSpan(name: string, options?: OtelSpanOptions, context?: unknown): OtelSpan
}

/**
 * The `context` and `trace` objects of `@opentelemetry/api`, which make the span of a statement a
 * child of the span of its transaction.
 *
 * ```ts
 * import { context, trace } from "@opentelemetry/api"
 * import { createOtelListener } from "sumak/otel"
 * import type { OtelApi } from "sumak/otel"
 *
 * const api: OtelApi = { context, trace }
 * createOtelListener({ tracer: trace.getTracer("app"), api })
 * ```
 *
 * @experimental
 */
export interface OtelApi {
  readonly context: { active(): unknown }
  readonly trace: { setSpan(context: unknown, span: OtelSpan): unknown }
}

/** @experimental */
export interface OtelSpan {
  setAttribute(key: string, value: string | number | boolean): void
  setStatus(status: { code: OtelSpanStatusCode; message?: string }): void
  recordException(error: { name: string; message?: string }): void
  end(endTime?: number): void
}

/** @experimental */
export interface OtelSpanOptions {
  kind?: OtelSpanKind
  attributes?: Record<string, string | number | boolean>
  startTime?: number
}

/**
 * Mirrors `@opentelemetry/api`'s `SpanKind` enum values. The real enum
 * resolves to numbers 0..4; we inline the values so callers who pass
 * a real tracer get matching kinds, and callers who supply a hand-
 * rolled mock can choose whether to consume them.
 *
 * @experimental
 */
export const OtelSpanKind = {
  INTERNAL: 0,
  SERVER: 1,
  CLIENT: 2,
  PRODUCER: 3,
  CONSUMER: 4,
} as const
export type OtelSpanKind = (typeof OtelSpanKind)[keyof typeof OtelSpanKind]

/** @experimental */
export const OtelSpanStatusCode = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
} as const
export type OtelSpanStatusCode = (typeof OtelSpanStatusCode)[keyof typeof OtelSpanStatusCode]

/** @experimental */
export interface InstrumentOptions {
  readonly tracer: OtelTracer
  /** The `db.namespace` attribute; on PostgreSQL the convention is `database|schema`. */
  readonly namespace?: string
  /** Attributes added to every span, such as `server.address` and `server.port`. */
  readonly attributes?: Readonly<Record<string, string | number | boolean>>
  /**
   * Records the SQL as `db.query.text`. Parameter values are never in it, but a literal written
   * into the statement is. Default: `false`
   */
  readonly includeSql?: boolean
  /**
   * Records each parameter as `db.query.parameter.<index>`, printed as {@link ParamFormat} says;
   * `"show"` also records the message of a failed statement. A `.sensitive()` parameter is
   * `<redacted>` under every setting. Default: none, no parameter is recorded
   */
  readonly params?: ParamFormat
  /** Overrides the span name: the operation and the tables, or `transaction <db.system.name>`. */
  readonly spanName?: (event: QueryEvent) => string
  /** Makes statement spans children of their transaction's span. Default: they are siblings */
  readonly api?: OtelApi
}

const SYSTEM: Record<Engine, string> = {
  pg: "postgresql",
  mysql: "mysql",
  mariadb: "mariadb",
  sqlite: "sqlite",
  mssql: "microsoft.sql_server",
}

const MAX_SUMMARY = 255

function summaryOf(event: QueryEvent): string | undefined {
  if (event.operation === undefined) return undefined
  let summary: string = event.operation
  for (const table of event.tables) {
    if (summary.length + 1 + table.length > MAX_SUMMARY) break
    summary += ` ${table}`
  }
  return summary
}

/**
 * Wire sumak's onQuery events into an OpenTelemetry tracer. Returns a listener you can hand to
 * `SumakConfig.onQuery`. Spans follow the database conventions of OpenTelemetry semantic
 * conventions 1.46; a transaction is one span, and with `api` its statements are children of it.
 *
 * ```ts
 * import { context, trace } from "@opentelemetry/api"
 * import { sumak } from "sumak"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { createOtelListener } from "sumak/otel"
 * import { pgDialect } from "sumak/pg"
 * import { Pool } from "pg"
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   driver: pgDriver(new Pool()),
 *   schema,
 *   onQuery: createOtelListener({
 *     tracer: trace.getTracer("myapp"),
 *     api: { context, trace },
 *     attributes: { "server.address": "db.internal" },
 *   }),
 * })
 * ```
 *
 * For composition with an existing listener, use {@link combineListeners}.
 *
 * @experimental
 */
export function createOtelListener(options: InstrumentOptions): OnQueryListener {
  const { tracer, api, params } = options
  // Correlation id (from QueryEvent.id) → live span. We end the span
  // on the matching end / error event. A small Map is plenty — at
  // most a few hundred in-flight queries per instance.
  const inFlight = new Map<number, OtelSpan>()

  const start = (event: QueryEvent): OtelSpan => {
    const system = SYSTEM[event.engine]
    const attributes: Record<string, string | number | boolean> = {
      ...options.attributes,
      "db.system.name": system,
    }
    if (event.label !== undefined) attributes["db.sumak.label"] = event.label
    if (event.target !== undefined) attributes["db.sumak.target"] = event.target
    if (event.kind === "transaction") {
      const name = options.spanName?.(event) ?? `transaction ${system}`
      return tracer.startSpan(name, { kind: OtelSpanKind.INTERNAL, attributes })
    }
    const summary = summaryOf(event)
    if (event.operation !== undefined) attributes["db.operation.name"] = event.operation
    if (event.tables.length === 1) attributes["db.collection.name"] = event.tables[0]!
    if (options.namespace !== undefined) attributes["db.namespace"] = options.namespace
    if (summary !== undefined) attributes["db.query.summary"] = summary
    if (options.includeSql) attributes["db.query.text"] = event.sql
    if (params !== undefined) {
      for (const [i, text] of formatParams(event.params, event.sensitiveParams, params).entries()) {
        attributes[`db.query.parameter.${i}`] = text
      }
    }
    const name = options.spanName?.(event) ?? summary ?? system
    const spanOptions = { kind: OtelSpanKind.CLIENT, attributes }
    const parent = event.txId === undefined ? undefined : inFlight.get(event.txId)
    return api === undefined || parent === undefined
      ? tracer.startSpan(name, spanOptions)
      : tracer.startSpan(name, spanOptions, api.trace.setSpan(api.context.active(), parent))
  }

  return (event: QueryEvent): void => {
    if (event.phase === "start") {
      inFlight.set(event.id, start(event))
      return
    }

    const span = inFlight.get(event.id)
    if (!span) return // Missed start — nothing we can correlate to.
    inFlight.delete(event.id)

    if (event.phase === "end") {
      if (event.kind === "query" && event.rowCount !== undefined) {
        span.setAttribute("db.response.returned_rows", event.rowCount)
      }
      if (event.affected !== undefined) span.setAttribute("db.sumak.affected", event.affected)
      span.end()
      return
    }

    const code = nativeCodeOf(event.engine, event.error)
    const error = safeError(event.error, params === "show")
    const named = event.error instanceof Error && Boolean(event.error.name)
    span.setAttribute("error.type", code ?? (named ? error.name : "_OTHER"))
    if (code !== undefined && event.kind !== "transaction") {
      span.setAttribute("db.response.status_code", code)
    }
    span.recordException({ name: error.name, message: safeErrorText(error) })
    span.setStatus({ code: OtelSpanStatusCode.ERROR, message: safeErrorText(error) })
    span.end()
  }
}

/**
 * Compose multiple onQuery listeners into one. Every listener is called in order, also after one
 * throws; then the first error is thrown again, so that `sumak()` reports it. The promises of
 * async listeners are returned as one.
 *
 * ```ts
 * import { sumak } from "sumak"
 * import { combineListeners } from "sumak/otel"
 * import { pgDialect } from "sumak/pg"
 *
 * const slow: string[] = []
 * const onQuery = combineListeners(
 *   (event) => console.log(event.phase, event.operation),
 *   (event) => {
 *     if (event.phase === "end" && event.durationMs > 200) slow.push(event.sql)
 *   },
 * )
 * sumak({ dialect: pgDialect(), schema, onQuery })
 * ```
 *
 * @experimental
 */
export function combineListeners(...listeners: OnQueryListener[]): OnQueryListener {
  return (event): unknown => {
    const pending: unknown[] = []
    let failed: { error: unknown } | undefined
    for (const listener of listeners) {
      try {
        pending.push((listener as (event: QueryEvent) => unknown)(event))
      } catch (error) {
        failed ??= { error }
      }
    }
    const settled = pending.some((result) => result instanceof Promise)
      ? Promise.all(pending)
      : undefined
    if (failed === undefined) return settled
    // The error thrown below is the one reported; a rejection must not end the process.
    settled?.catch(() => {})
    throw failed.error
  }
}

/**
 * What the statement of an event does: `event.operation`. `undefined` for a raw statement.
 *
 * @experimental
 */
export function operationOf(event: QueryEvent): QueryOperation | undefined {
  return event.operation
}
