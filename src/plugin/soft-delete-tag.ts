import type { ResolvedSoftDeleteConfig } from "./soft-delete.ts"
import type { SumakPlugin } from "./types.ts"

/** Marks the `softDelete` plugin: finding it by its class would bundle it into every application. */
export const SOFT_DELETE: unique symbol = Symbol("sumak.softDelete")

export interface SoftDeleting extends SumakPlugin {
  readonly [SOFT_DELETE]: true
  getConfig(): ResolvedSoftDeleteConfig
}

export const isSoftDeleting = (plugin: SumakPlugin): plugin is SoftDeleting => SOFT_DELETE in plugin
