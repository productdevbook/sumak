import type { SumakPlugin } from "./types.ts"

const structural = new WeakSet<SumakPlugin>()

/**
 * Declares that what `plugin` makes of a statement follows from the structure of the statement and
 * from its own options, and that a value it takes from a request comes as a `ContextValue`. The
 * text of a statement is then kept for the next one of the same structure.
 *
 * A plugin that is not declared here has every statement compiled in full, so forgetting to declare
 * one costs time and nothing else.
 *
 * @internal
 */
export function markStructural(plugin: SumakPlugin): void {
  structural.add(plugin)
}

/** A copy of a declared plugin, or one with a method of its own, is not declared. @internal */
export function isStructural(plugin: SumakPlugin): boolean {
  return (
    structural.has(plugin) &&
    !Object.hasOwn(plugin, "transformNode") &&
    !Object.hasOwn(plugin, "transformTree")
  )
}
