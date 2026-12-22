import type { ASTNode } from "../ast/nodes.ts"
import { bounded, resultTransformer } from "../driver/execute.ts"
import type { RowTransformer, SumakExecutor } from "../driver/execute.ts"
import { deriveResultContext } from "../plugin/result-context.ts"
import { schemaTableKeys } from "../plugin/table-key.ts"
import type { CompiledQuery } from "../types.ts"
import type { QueryContext } from "./context.ts"

/**
 * A statement as its builder has put it together, and the last step to the node that is compiled:
 * the columns lose the qualifier `alias`. A statement whose text is known does not take that step.
 */
export class Draft<N extends ASTNode = ASTNode> {
  readonly raw: N
  readonly alias: string | undefined
  readonly #unqualify: ((node: any, alias: string) => ASTNode) | undefined
  #node: N | undefined

  constructor(raw: N, alias?: string, unqualify?: (node: any, alias: string) => ASTNode) {
    this.raw = raw
    this.alias = unqualify === undefined ? undefined : alias
    this.#unqualify = unqualify
  }

  get node(): N {
    return (this.#node ??= this.finished(this.raw))
  }

  /** The last step for a copy of `raw`. */
  finished(raw: ASTNode): N {
    const { alias } = this
    return (alias === undefined ? raw : this.#unqualify!(raw, alias)) as N
  }

  /** The same statement with a LIMIT of `n`, when it has none. */
  bounded(n: number): Draft<N> {
    const raw = bounded(this.raw, n) as N
    return raw === this.raw ? this : new Draft(raw, this.alias, this.#unqualify)
  }
}

export function compileDraft(ctx: QueryContext, draft: Draft): CompiledQuery {
  return ctx.compileDraft === undefined ? ctx.compile(draft.node) : ctx.compileDraft(draft)
}

/** A statement compiled, and what makes its rows. */
export function rowQuery(
  ctx: QueryContext,
  exec: SumakExecutor,
  draft: Draft,
): { readonly query: CompiledQuery; readonly transform: RowTransformer } {
  const query = compileDraft(ctx, draft)
  const transform = resultTransformer(
    exec,
    () => deriveResultContext(draft.node, schemaTableKeys(ctx.schema)),
    query,
  )
  return { query, transform }
}
