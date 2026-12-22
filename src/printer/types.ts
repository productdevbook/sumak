import type { CompiledQuery } from "../types.ts"

/** How the text is laid out. The SQL means the same whatever is given. */
export interface PrintOptions {
  /** Each clause on a line of its own, nested selects indented. */
  readonly pretty?: boolean
  /** Values written as literals instead of bound, for reading only: `params` is empty. */
  readonly inline?: boolean
}

/** @experimental */
export interface Printer {
  print(node: import("../ast/nodes.ts").ASTNode, options?: PrintOptions): CompiledQuery
  /** @internal The positions of the last printed statement whose value a log may show. */
  readonly visibleParams?: ReadonlySet<number>
  /** @internal Set to a list before `print()`: the node behind each parameter it binds. */
  bound?: import("../ast/nodes.ts").ParamNode[]
  /**
   * Convert one value into the form the driver accepts.
   *
   * Printing does this on the way past. It is exposed because a compiled query
   * fills its placeholders without printing anything, and both paths have to
   * hand the driver the same values — a `bigint` reaching `pg` unconverted is
   * rejected by the driver.
   */
  coerceParam(
    value: unknown,
    position?: number,
    codec?: import("../schema/codec.ts").Codec,
    column?: string,
  ): unknown
}
