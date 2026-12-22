import type { ASTNode } from "../ast/nodes.ts"
import { InvalidQueryError } from "../errors.ts"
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

/**
 * A value that a statement whose text is kept takes from the context of each call. `from` must not
 * close over the context of the call it is made in: the statement outlives it.
 *
 * @internal
 */
export class ContextValue extends LateValue {
  readonly from: (context: unknown) => unknown

  constructor(from: (context: unknown) => unknown) {
    super(readWithoutContext)
    this.from = from
  }
}

function readWithoutContext(): never {
  throw new InvalidQueryError("the text of a statement was run without the values of a call.")
}

/** How a compiled query wants its per-request values, filled in while the plugins run. */
export interface Binding {
  /** Set when the SQL itself depends on the request, so every call has to compile again. */
  perCall: boolean
  /** The text is kept for other calls: every value of the request has to be a `ContextValue`. */
  readonly template?: boolean
}

/** `binding` is given by a query compiled once and called many times, and omitted otherwise. */
export type CompileFn = (node: ASTNode, binding?: Binding, options?: PrintOptions) => CompiledQuery

let current: Binding | undefined
let instanceContext: unknown
let errorValues = false

/**
 * Run the plugins for a statement; a nested compile inside them starts with its own binding.
 * `context` is what `db.withContext()` gave the instance that compiles, and `values` its
 * `errors.params`.
 *
 * @internal
 */
export function withBinding<T>(
  binding: Binding | undefined,
  run: () => T,
  context?: unknown,
  values = false,
): T {
  const outer = current
  const outerContext = instanceContext
  const outerValues = errorValues
  current = binding
  instanceContext = context
  errorValues = values
  try {
    return run()
  } finally {
    current = outer
    instanceContext = outerContext
    errorValues = outerValues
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

/** Whether an error thrown while the plugins run may carry a parameter value. @internal */
export function errorsCarryValues(): boolean {
  return errorValues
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
