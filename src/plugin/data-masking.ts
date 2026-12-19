import { RawResultNotScopedError } from "../errors.ts"
import type { PluginTargets, ResultContext, SumakPlugin } from "./types.ts"

type MaskFunction = (value: unknown) => unknown

export interface DataMaskingConfig {
  rules: {
    column: string
    mask: MaskFunction | "email" | "phone" | "partial"
  }[]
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
  private rules: Map<string, MaskFunction>
  readonly targets: PluginTargets

  constructor(config: DataMaskingConfig) {
    this.targets = { columns: config.rules.map((r) => ({ column: r.column })) }
    this.rules = new Map()
    for (const rule of config.rules) {
      const fn = typeof rule.mask === "string" ? builtinMasks[rule.mask] : rule.mask
      if (fn) {
        this.rules.set(rule.column, fn)
      }
    }
  }

  transformResult(rows: Record<string, unknown>[], ctx?: ResultContext): Record<string, unknown>[] {
    if (ctx?.raw === true && rows.length > 0) {
      const named = rows.some((row) => [...this.rules.keys()].some((column) => column in row))
      if (!named)
        throw new RawResultNotScopedError({ plugin: this.name, columns: [...this.rules.keys()] })
    }
    return rows.map((row) => {
      const masked = { ...row }
      for (const [column, fn] of this.rules) {
        if (column in masked) {
          masked[column] = fn(masked[column])
        }
      }
      return masked
    })
  }
}
