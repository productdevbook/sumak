import { markNewConjuncts } from "../ast/injected.ts"
import type {
  ASTNode,
  DeleteNode,
  ExplainNode,
  InsertNode,
  MergeNode,
  SelectNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import type { NestedPlan } from "../driver/result-plan.ts"
import type { OutputSources } from "../driver/result-sources.ts"
import { InvalidConfigError } from "../errors.ts"
import { currentContext } from "./late-bound.ts"
import { isSoftDeleting } from "./soft-delete-tag.ts"
import type { ResolvedSoftDeleteConfig } from "./soft-delete.ts"
import { isStructural } from "./structural.ts"
import type { ResultContext, SumakPlugin } from "./types.ts"

function markPredicates(before: ASTNode, after: ASTNode, plugin: string): ASTNode {
  if (
    (before.type !== "update" && before.type !== "delete") ||
    (after.type !== "update" && after.type !== "delete") ||
    !after.where
  ) {
    return after
  }
  const where = markNewConjuncts(before.where, after.where, plugin)
  return where === after.where ? after : { ...after, where }
}

/**
 * Manages plugin execution pipeline.
 * Plugins are applied sequentially in registration order.
 *
 * **Security:** Only AST-level transforms are allowed. Plugins cannot modify
 * compiled SQL strings directly, preserving parameterization guarantees.
 *
 * **Traversal.** The manager extends {@link ASTWalker}: every
 * nested `SelectNode` reached through CTEs, FROM/JOIN subqueries,
 * INSERT sources, UPDATE/DELETE joins, WHERE/HAVING/EXISTS/IN
 * subqueries, MERGE source + WHEN conditions, EXPLAIN statements, and
 * expression-level subqueries is passed through the plugin chain. The
 * walker's exhaustive switch guarantees we fail the compile when a new
 * AST variant is added without updating the traversal.
 *
 * @internal
 */
export class PluginManager extends ASTWalker {
  private readonly plugins: readonly SumakPlugin[]
  // Cached at construction so the no-plugin short-circuit in
  // `transformNode` doesn't have to walk `plugins.some(...)` on
  // every compile. The plugin list is frozen at construction, so
  // this can never go stale.
  private readonly hasTransformNode: boolean
  /** Whether every plugin that rewrites statements declares that their structure decides how. */
  readonly structural: boolean

  constructor(plugins: SumakPlugin[]) {
    super()
    this.plugins = Object.freeze([...plugins])
    let hasTransformNode = false
    for (const p of plugins) {
      if (p.transformNode || p.transformTree) {
        hasTransformNode = true
        break
      }
    }
    this.hasTransformNode = hasTransformNode
    this.structural = plugins.every(
      (p) => (!p.transformNode && !p.transformTree) || isStructural(p),
    )
  }

  /**
   * Apply all `transformNode` phases in order to the top-level node, then
   * descend into every nested statement / expression slot and re-apply
   * the chain to each `SelectNode` encountered. Idempotency flags on
   * individual plugins (e.g. `MultiTenantApplied`) keep double-applied
   * transforms from stacking.
   */
  transformNode(node: ASTNode): ASTNode {
    // Short-circuit when no plugin implements `transformNode` — avoids
    // allocating a new AST on the hot no-plugins path and preserves
    // object identity for callers that compare with `toBe`. The flag
    // is computed once at construction; pre-PR this was a `.some(...)`
    // walk per call.
    if (!this.hasTransformNode) return node

    // Dispatching through visitNode already applies the plugin chain at
    // every SelectNode / DML node it reaches (see the visit* overrides).
    // Top-level chain application is done inside those overrides too.
    let result = this.visitNode(node)
    for (const plugin of this.plugins) {
      if (plugin.transformTree) result = plugin.transformTree(result, currentContext())
    }
    return result
  }

  /** Whether any plugin rewrites statements. */
  rewrites(): boolean {
    return this.hasTransformNode
  }

  private applyPluginChain(node: ASTNode): ASTNode {
    let result = node
    for (const plugin of this.plugins) {
      if (!plugin.transformNode) continue
      const next = plugin.transformNode(result, currentContext())
      result = next === result ? result : markPredicates(result, next, plugin.name)
    }
    return result
  }

  // ── Walker overrides: push each nested SELECT through the plugin chain
  //    on the way in, so inner SELECTs get the same plugin treatment as
  //    the outer query. visitSelect (and sibling DML visitors) run the
  //    chain and then delegate to the base walker to recurse into this
  //    node's own children.

  override visitSelect(node: SelectNode): SelectNode {
    const transformed = this.applyPluginChain(node) as SelectNode
    return super.visitSelect(transformed)
  }

  override visitInsert(node: InsertNode): InsertNode {
    const transformed = this.applyPluginChain(node) as InsertNode
    return super.visitInsert(transformed)
  }

  override visitUpdate(node: UpdateNode): UpdateNode {
    const transformed = this.applyPluginChain(node) as UpdateNode
    return super.visitUpdate(transformed)
  }

  override visitDelete(node: DeleteNode): DeleteNode {
    const transformed = this.applyPluginChain(node) as DeleteNode
    return super.visitDelete(transformed)
  }

  override visitMerge(node: MergeNode): MergeNode {
    const transformed = this.applyPluginChain(node) as MergeNode
    return super.visitMerge(transformed)
  }

  override visitExplain(node: ExplainNode): ExplainNode {
    // EXPLAIN itself is not a DML target plugins rewrite — but its
    // inner statement is, and the base walker already routes it through
    // visitNode → visit{Select,Insert,...} which re-apply the chain.
    return super.visitExplain(node)
  }

  /**
   * Apply all `transformResult` phases in order. `ctx` (optional) is
   * forwarded to each plugin so handlers that care about source
   * tables / column maps see them; plugins written against the older
   * single-arg signature simply ignore the extra argument.
   */
  transformResult(rows: Record<string, unknown>[], ctx?: ResultContext): Record<string, unknown>[] {
    let result = rows
    for (const plugin of this.plugins) {
      if (plugin.transformResult) {
        result = plugin.transformResult(result, ctx)
      }
    }
    return result
  }

  /** The result plugins that run on one row at a time, on rows nested in a column of another row. */
  transformNested(
    rows: Record<string, unknown>[],
    nested: readonly NestedPlan[],
    sources: OutputSources | undefined,
    contextOf: (plan: NestedPlan, sources: OutputSources | undefined) => ResultContext,
  ): void {
    const plugins = this.plugins.filter((p) => p.transformResult && p.perRow === true)
    if (plugins.length === 0) return
    const run = (
      parents: Record<string, unknown>[],
      plans: readonly NestedPlan[],
      outer: OutputSources | undefined,
    ): void => {
      for (const plan of plans) {
        const { key, kind, nested: inner } = plan
        const own = outer?.outputs[key]?.nested
        const ctx = contextOf(plan, own)
        for (const parent of parents) {
          const value = parent[key]
          if (value === null || value === undefined) continue
          let children = (kind === "array" ? value : [value]) as Record<string, unknown>[]
          run(children, inner, own)
          for (const plugin of plugins) children = plugin.transformResult!(children, ctx)
          parent[key] = kind === "array" ? children : (children[0] ?? null)
        }
      }
    }
    run(rows, nested, sources)
  }

  needsOutputSources(): boolean {
    return this.plugins.some((p) => p.needsOutputSources === true && p.transformResult)
  }

  masks(column: string): boolean {
    return this.plugins.some((p) => p.masks?.(column) === true)
  }

  /** Throws when a plugin with `transformResult` has not declared `perRow: true`. */
  assertStreamable(): void {
    for (const plugin of this.plugins) {
      if (plugin.transformResult && plugin.perRow !== true) {
        throw new InvalidConfigError(
          `plugin "${plugin.name}" has transformResult without perRow: true, so it cannot run on stream()`,
          "plugins",
        )
      }
    }
  }

  /** What `db.softDelete()` and `db.restore()` write; `undefined` without the plugin. */
  softDeleteConfig(): ResolvedSoftDeleteConfig | undefined {
    return this.plugins.find(isSoftDeleting)?.getConfig()
  }
}
