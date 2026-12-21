import type { ASTNode } from "../ast/nodes.ts"
import type { PrintOptions } from "../printer/types.ts"
import type { Codec } from "../schema/codec.ts"
import type { CompiledQuery } from "../types.ts"

/**
 * A parameter value read when a compiled query is called, not when it is compiled.
 *
 * @internal
 */
export class LateValue {
  readonly read: () => unknown
  readonly codec: Codec | undefined
  readonly column: string | undefined

  constructor(read: () => unknown, codec?: Codec, column?: string) {
    this.read = read
    this.codec = codec
    this.column = column
  }
}

/** How a compiled query wants its per-request values, filled in while the plugins run. */
export interface Binding {
  /** Set when the SQL itself depends on the request, so every call has to compile again. */
  perCall: boolean
}

/** `binding` is given by a query compiled once and called many times, and omitted otherwise. */
export type CompileFn = (node: ASTNode, binding?: Binding, options?: PrintOptions) => CompiledQuery

let current: Binding | undefined
let instanceContext: unknown

/**
 * Run the plugins for a statement; a nested compile inside them starts with its own binding.
 * `context` is what `db.withContext()` gave the instance that compiles.
 *
 * @internal
 */
export function withBinding<T>(binding: Binding | undefined, run: () => T, context?: unknown): T {
  const outer = current
  const outerContext = instanceContext
  current = binding
  instanceContext = context
  try {
    return run()
  } finally {
    current = outer
    instanceContext = outerContext
  }
}

/**
 * The binding of the compiled query being built, or `undefined` when the statement runs at once.
 *
 * @internal
 */
export function currentBinding(): Binding | undefined {
  return current
}

/**
 * The context of the instance whose statement the plugins run on. Compiling is synchronous, so a
 * plugin that reads it while it runs never sees another instance's.
 *
 * @internal
 */
export function currentContext(): unknown {
  return instanceContext
}

let lateDefaults = false

/**
 * Build a statement for a compiled query: an application-side default becomes a `LateValue`
 * read at every call instead of a value read now.
 *
 * @internal
 */
export function withLateDefaults<T>(run: () => T): T {
  const outer = lateDefaults
  lateDefaults = true
  try {
    return run()
  } finally {
    lateDefaults = outer
  }
}

/** @internal */
export function lateDefaultsActive(): boolean {
  return lateDefaults
}
