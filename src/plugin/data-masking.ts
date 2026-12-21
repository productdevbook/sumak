import type { OutputSource } from "../driver/result-sources.ts"
import { InvalidConfigError, RawResultNotScopedError } from "../errors.ts"
import type { PluginSchema, PluginTargets, ResultContext, SumakPlugin } from "./types.ts"

type MaskFunction = (value: unknown) => unknown

export interface DataMaskingConfig {
  rules: {
    column: string
    mask: MaskFunction | "email" | "phone" | "partial"
  }[]
  /**
   * What to do with the rows of `db.raw`, which have no column map. `"throw"` (default) refuses
   * rows in which no configured column appears by name; `"byName"` masks the configured names
   * and returns the other columns as they are.
   */
  raw?: "throw" | "byName"
}

function maskEmail(value: unknown): unknown {
  if (typeof value !== "string") return value
  const atIndex = value.indexOf("@")
  if (atIndex < 0) return value
  const local = value.slice(0, atIndex)
  const domain = value.slice(atIndex)
  const keep = local.slice(0, 2)
  return `${keep}***${domain}`
}

function maskPhone(value: unknown): unknown {
  if (typeof value !== "string") return value
  const last4 = value.slice(-4)
  return `***${last4}`
}

function maskPartial(value: unknown): unknown {
  if (typeof value !== "string") return value
  const keep = value.slice(0, 2)
  return `${keep}***`
}

const builtinMasks: Record<string, MaskFunction> = {
  email: maskEmail,
  phone: maskPhone,
  partial: maskPartial,
}

/**
 * Result-transform plugin that masks sensitive data in query results.
 *
 * Supports built-in mask types (`"email"`, `"phone"`, `"partial"`) and
 * custom mask functions.
 *
 * ```ts
 * import { dataMasking, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   plugins: [
 *     dataMasking({
 *       rules: [
 *         { column: "email", mask: "email" },
 *         { column: "name", mask: "partial" },
 *       ],
 *     }),
 *   ],
 * })
 * ```
 *
 * @internal
 */
export class DataMaskingPlugin implements SumakPlugin {
  readonly name = "data-masking"
  readonly perRow = true
  readonly needsOutputSources = true
  private readonly raw: "throw" | "byName"
  private rules: Map<string, MaskFunction>
  private readonly lowered: ReadonlySet<string>
  /** Rules by database name, the name raw SQL uses. */
  private readonly rawRules: ReadonlyMap<string, MaskFunction>
  private readonly config: DataMaskingConfig
  readonly targets: PluginTargets

  constructor(config: DataMaskingConfig, schema?: PluginSchema) {
    this.config = config
    const raw = config.raw ?? "throw"
    if (raw !== "throw" && raw !== "byName") {
      throw new InvalidConfigError(`dataMasking: raw must be "throw" or "byName"`, "raw")
    }
    this.raw = raw
    this.targets = { columns: config.rules.map((r) => ({ column: r.column })) }
    this.rules = new Map()
    for (const rule of config.rules) {
      const fn = typeof rule.mask === "string" ? builtinMasks[rule.mask] : rule.mask
      if (fn) {
        this.rules.set(rule.column, fn)
      }
    }
    const rawRules = new Map(this.rules)
    for (const [column, fn] of this.rules) {
      for (const name of schema?.databaseNames(column) ?? []) {
        if (!rawRules.has(name)) rawRules.set(name, fn)
      }
    }
    this.rawRules = rawRules
    this.lowered = new Set([...rawRules.keys()].map((column) => column.toLowerCase()))
  }

  bind(schema: PluginSchema): SumakPlugin {
    return new DataMaskingPlugin(this.config, schema)
  }

  masks(column: string): boolean {
    return this.rules.has(column)
  }

  private hiddenIn(source: OutputSource): string[] {
    return source.columns.filter(
      (column) =>
        this.rules.has(column) || (!source.exact && this.lowered.has(column.toLowerCase())),
    )
  }

  transformResult(rows: Record<string, unknown>[], ctx?: ResultContext): Record<string, unknown>[] {
    if (rows.length === 0) return rows
    if (ctx?.raw === true && this.raw === "throw") {
      const named = rows.some((row) => [...this.rawRules.keys()].some((column) => column in row))
      if (!named) {
        throw new RawResultNotScopedError({ plugin: this.name, columns: [...this.rules.keys()] })
      }
    }
    const sources = ctx?.outputSources
    if (sources !== undefined) {
      const hidden = sources.unnamed.find((column) => this.lowered.has(column.toLowerCase()))
      if (hidden !== undefined) {
        throw new RawResultNotScopedError({
          plugin: this.name,
          columns: [hidden],
          output: "(unnamed)",
        })
      }
      for (const [output, source] of Object.entries(sources.outputs)) {
        const columns = this.hiddenIn(source)
        if (columns.length > 0 && !rows.every((row) => Object.hasOwn(row, output))) {
          throw new RawResultNotScopedError({ plugin: this.name, columns, output })
        }
      }
    }
    const actions = new Map<string, MaskFunction | undefined>()
    const actionOf = (key: string): MaskFunction | undefined => {
      if (actions.has(key)) return actions.get(key)
      let fn = ctx?.raw === true ? this.rawRules.get(key) : this.rules.get(key)
      const source =
        sources !== undefined && Object.hasOwn(sources.outputs, key)
          ? sources.outputs[key]
          : undefined
      const hidden = source === undefined ? [] : this.hiddenIn(source)
      if (source !== undefined && hidden.length > 0) {
        if (!source.exact || source.columns.length !== 1) {
          throw new RawResultNotScopedError({ plugin: this.name, columns: hidden, output: key })
        }
        fn = this.rules.get(hidden[0]!)
      }
      actions.set(key, fn)
      return fn
    }
    return rows.map((row) => {
      const masked = { ...row }
      for (const key of Object.keys(row)) {
        const fn = actionOf(key)
        if (fn) masked[key] = fn(masked[key])
      }
      return masked
    })
  }
}
