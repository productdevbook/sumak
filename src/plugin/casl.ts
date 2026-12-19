import { col } from "../ast/expression.ts"
import type {
  ASTNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  SelectNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { buildWhereNode, ForbiddenByCaslError } from "../casl/where.ts"
import type { AbilityLike } from "../casl/where.ts"
import { RowScopeError } from "../errors.ts"
import {
  andInto,
  deriveTable,
  keepsItself,
  qualifyColumns,
  scopeDmlSources,
  scopeSelectSources,
  sourceName,
  viewGuard,
} from "./row-scope.ts"
import type { RowScope, ScopeAction } from "./row-scope.ts"
import type { PluginViews, SumakPlugin } from "./types.ts"

/**
 * Config for {@link caslAuthz}.
 *
 * The plugin is DB-generic for typo protection on the `subjects` map:
 * `caslAuthz<DB>({ subjects: { postz: "Post" } })` fails to compile
 * when `postz` isn't a table in `DB`. Without the generic argument
 * the config still works (plain `Record<string, string>`), so ad-hoc
 * callers don't have to thread `DB` through every call site.
 *
 * ## What it does
 *
 * At AST-transform time, for every table in {@link subjects} in every position
 * it can occur (FROM, JOINs, UPDATE ... FROM, DELETE ... USING, MERGE source):
 *
 *   1. Look up the subject string (`posts` → `"Post"`).
 *   2. Walk `ability.rulesFor(mappedAction, subject)` and compose a
 *      ucast AST the same way CASL's own `rulesToAST` does (positive
 *      rules OR'd, inverted rules AND-NOT'd).
 *   3. If no rule matches (forbidden), throw
 *      {@link ForbiddenByCaslError} unless `onForbidden: "empty"` is
 *      set — then inject `WHERE FALSE` instead.
 *   4. Otherwise, convert the ucast tree to a sumak
 *      {@link ExpressionNode}, qualify its columns when more than one table is
 *      in scope, and AND it into the existing WHERE (or a join's ON). Where
 *      that is not exactly "filter the table first" (RIGHT/FULL/CROSS joins) the
 *      table is replaced by a derived `(SELECT * FROM t WHERE …) AS t`.
 *
 * The statement's own table uses its action (`select` → read, `update`,
 * `delete`); every other table that is only read (joins, FROM / USING, a MERGE
 * source) uses the read action. DO UPDATE / ON DUPLICATE KEY UPDATE and MERGE
 * matched/not-matched-by-source branches use the update or delete action.
 *
 * No CASL import required at the sumak side — we depend on the
 * structural `ability.rulesFor(...)` contract, which is stable across
 * every `@casl/ability` version since 5.x. See the `where.ts`
 * docstring for the reasoning behind not calling `rulesToAST` from
 * `@casl/ability/extra` directly (TypeScript generic variance).
 *
 * ## What it deliberately does NOT do
 *
 *   - **INSERT values.** Validating an INSERT's `values` against CASL's
 *     conditions is a footgun: conditions can reference columns the
 *     caller didn't set (server-generated defaults, trigger-set
 *     values), leading to false positives (block a valid insert) or
 *     false negatives (silently allow an unauthorized one). Use
 *     `multiTenant` to inject tenant columns, or verify inserts
 *     application-side with `ability.can('create', subject(...))`.
 *     @casl/prisma's `accessibleBy` makes the same choice.
 *   - **Field-level permit/forbid.** `permittedFieldsOf` support
 *     (prune SELECT columns, strip UPDATE SET keys) is intentionally
 *     out of v1 — it needs schema introspection to expand `SELECT *`,
 *     which the plugin layer doesn't have. Planned for a later pass.
 *
 * ## Ordering with other plugins
 *
 * Register `caslAuthz` **before** `multiTenant`: authz filters rows
 * first, tenancy narrows them further. The observable SQL is
 * `WHERE casl_where AND tenant_id = ?`. Reversing the order still
 * produces semantically equivalent SQL, but the intuitive layering
 * (authz → tenancy → business) is lost. The two plugins use
 * separate idempotency flags
 * ({@link QueryFlags.CaslAuthzApplied} and
 * {@link QueryFlags.MultiTenantApplied}) so recursive traversal of
 * nested SELECTs doesn't double-apply either filter.
 */
export interface CaslAuthzConfig<DB = Record<string, unknown>> {
  /**
   * CASL ability — either a single instance, or a factory function
   * called once per query compile to fetch the current request's
   * ability.
   *
   * Passing a function is the recommended pattern when you reuse a
   * single sumak instance across multiple requests (a pooled DB
   * connection, a serverless handler that survives between
   * invocations). The factory typically reads from an
   * `AsyncLocalStorage` populated at the request boundary:
   *
   * ```ts
   * const abilityCtx = new AsyncLocalStorage<AbilityLike>()
   *
   * const db = sumak({
   *   plugins: [
   *     caslAuthz({
   *       ability: () => {
   *         const a = abilityCtx.getStore()
   *         if (!a) throw new Error("no ability in context — request middleware missing?")
   *         return a
   *       },
   *       subjects: { posts: "Post" },
   *     }),
   *   ],
   * })
   *
   * // request handler
   * abilityCtx.run(buildAbility(req.user), () => handleRequest(req, db))
   * ```
   *
   * Anything with a `rulesFor(action, subject)` method satisfies
   * {@link AbilityLike} — `PureAbility`, `MongoAbility`, `Ability`,
   * `@casl/prisma`, `@casl/mongoose`, etc. all work.
   */
  readonly ability: AbilityLike | (() => AbilityLike)
  /**
   * Table-name → CASL-subject-string map. Only tables listed here are
   * authz-filtered; everything else passes through untouched.
   */
  readonly subjects: Readonly<{ [K in keyof DB & string]?: string }>
  /**
   * SQL statement kind → CASL action name. Defaults:
   *   { select: "read", update: "update", delete: "delete" }
   * Override per-verb when your CASL rules use non-standard action
   * names (e.g. `"view"` instead of `"read"`).
   */
  readonly actions?: {
    readonly select?: string
    readonly update?: string
    readonly delete?: string
  }
  /**
   * What to do when the ability has no matching rule for a table in
   * `subjects`:
   *
   *   - `"throw"` (default): throw {@link ForbiddenByCaslError} at
   *     compile time. Matches `@casl/prisma` semantics. Safer —
   *     silent authz failures are classic bugs.
   *   - `"empty"`: inject `WHERE FALSE`; the query succeeds with
   *     zero rows. Matches Postgres RLS semantics. Useful when you
   *     specifically want the "is there anything visible at all?"
   *     question to return a clean empty set.
   */
  readonly onForbidden?: "throw" | "empty"
  /**
   * Views over a table in `subjects` return every row of it, so using one throws
   * {@link RowScopeError}. Name a view here to accept it; a view with its own entry in
   * `subjects` is filtered like a table.
   */
  readonly unscopedViews?: readonly string[]
}

/**
 * AST-rewriting plugin that enforces a CASL {@link AbilityLike}
 * against every SELECT / UPDATE / DELETE on a mapped table. See
 * {@link CaslAuthzConfig} for the full contract.
 *
 * ```ts
 * import { caslAuthz } from "sumak"
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   tables,
 *   plugins: [
 *     caslAuthz({
 *       ability,
 *       subjects: { posts: "Post", users: "User" },
 *       onForbidden: "throw",
 *     }),
 *     // Register multi-tenant AFTER caslAuthz — authz first, tenancy
 *     // narrows further.
 *     multiTenant({ tables: ["posts", "users"], tenantId: () => ctx.tenantId }),
 *   ],
 * })
 *
 * // Now every SELECT on `posts` silently picks up the CASL WHERE.
 * const rows = await db.selectFrom("posts").many()
 * // → SELECT ... FROM posts WHERE (casl-derived) AND tenant_id = ?
 * ```
 */
export function caslAuthz<DB = Record<string, unknown>>(config: CaslAuthzConfig<DB>): SumakPlugin {
  return buildCasl(config)
}

/**
 * MySQL runs ON DUPLICATE KEY UPDATE assignments left to right, and each carries the update rule
 * itself, so one that changes a column the rule reads must come after all the others.
 */
function assertReadBeforeAssigned(
  table: string,
  predicate: ExpressionNode,
  updates: readonly { column: string; value: ExpressionNode }[],
): void {
  const read = new Set<string>()
  class ColumnCollector extends ASTWalker {
    override visitExpression(expr: ExpressionNode): ExpressionNode {
      if (expr.type === "column_ref") read.add(expr.column)
      return super.visitExpression(expr)
    }
  }
  new ColumnCollector().visitExpression(predicate)
  const early = updates.slice(0, -1).find((u) => read.has(u.column) && !keepsItself(u))
  if (early) {
    throw new RowScopeError({
      plugin: "caslAuthz",
      table,
      reason: `the update rule reads ${early.column}, and MySQL would check the assignments after it against the new value; assign ${early.column} last`,
    })
  }
}

function buildCasl<DB>(config: CaslAuthzConfig<DB>, views?: PluginViews): SumakPlugin {
  const subjects = config.subjects as Readonly<Record<string, string | undefined>>
  const selectAction = config.actions?.select ?? "read"
  const updateAction = config.actions?.update ?? "update"
  const deleteAction = config.actions?.delete ?? "delete"
  const onForbidden = config.onForbidden ?? "throw"

  // Memoize the factory check so `typeof` doesn't run on every
  // whereFor() call — the shape is fixed once the plugin is built.
  // Resolves to the live ability instance each time on the factory
  // path, or returns the captured value on the static path.
  const abilityFactory = config.ability
  const resolveAbility: () => AbilityLike =
    typeof abilityFactory === "function"
      ? (abilityFactory as () => AbilityLike)
      : () => abilityFactory

  const actionNames: Record<ScopeAction, string> = {
    read: selectAction,
    update: updateAction,
    delete: deleteAction,
  }

  // The CASL-derived predicate for a table + action. `undefined` when the
  // table isn't in `subjects` (pass-through) or when the rule tree collapses
  // to TRUE (unconditional can). Forbidden throws, or becomes `FALSE` under
  // `onForbidden: "empty"`.
  function whereFor(table: string, action: ScopeAction): ExpressionNode | undefined {
    const subject = subjects[table]
    if (subject === undefined) return undefined
    const node = buildWhereNode(resolveAbility(), actionNames[action], subject)
    if (node === null) {
      if (onForbidden === "empty") return { type: "literal", value: false }
      throw new ForbiddenByCaslError(actionNames[action], subject)
    }
    if (node.type === "literal" && node.value === true) return undefined
    return node
  }

  const scope: RowScope = {
    plugin: "caslAuthz",
    flag: QueryFlags.CaslAuthzApplied,
    predicate(table, qualifier, action) {
      const predicate = whereFor(table.name, action)
      return predicate && qualifyColumns(predicate, qualifier)
    },
  }

  const guard =
    views &&
    viewGuard({
      plugin: "caslAuthz",
      option: "`subjects`",
      scoped: (name) => subjects[name] !== undefined,
      scopedNames: Object.keys(subjects),
      accepted: config.unscopedViews ?? [],
      views,
    })

  function scoped<N extends { flags?: number }>(node: N): N {
    return { ...node, flags: (node.flags ?? 0) | QueryFlags.CaslAuthzApplied }
  }

  function transformSelect(node: SelectNode): SelectNode {
    if ((node.flags ?? 0) & QueryFlags.CaslAuthzApplied) return node
    return scoped({ ...node, ...scopeSelectSources(node, scope) })
  }

  function transformUpdate(node: UpdateNode): UpdateNode {
    if ((node.flags ?? 0) & QueryFlags.CaslAuthzApplied) return node
    return scoped({
      ...node,
      ...scopeDmlSources({
        scope,
        target: node.table,
        extra: node.from,
        joins: node.joins,
        where: node.where,
        targetAction: "update",
      }),
    })
  }

  function transformDelete(node: DeleteNode): DeleteNode {
    if ((node.flags ?? 0) & QueryFlags.CaslAuthzApplied) return node
    return scoped({
      ...node,
      ...scopeDmlSources({
        scope,
        target: node.table,
        extra: node.using,
        joins: node.joins,
        where: node.where,
        targetAction: "delete",
      }),
    })
  }

  // Plain INSERT is untouched; only the branches that rewrite an existing row
  // (DO UPDATE, ON DUPLICATE KEY UPDATE) are authorised as an UPDATE.
  function transformInsert(node: InsertNode): InsertNode {
    if ((node.flags ?? 0) & QueryFlags.CaslAuthzApplied) return node
    if (node.insertMode === "INSERT OR REPLACE" && subjects[node.table.name] !== undefined) {
      throw new RowScopeError({
        plugin: "caslAuthz",
        table: node.table.name,
        reason: "INSERT OR REPLACE deletes the conflicting row without checking the delete rule",
      })
    }
    const qualifier = sourceName(node.table)
    let onConflict = node.onConflict
    if (onConflict && onConflict.action !== "nothing") {
      const predicate = scope.predicate(node.table, qualifier, "update")
      if (predicate) {
        onConflict = { ...onConflict, where: andInto(onConflict.where, predicate) }
      }
    }
    let onDuplicateKeyUpdate = node.onDuplicateKeyUpdate
    if (onDuplicateKeyUpdate && onDuplicateKeyUpdate.length > 0) {
      const predicate = scope.predicate(node.table, node.source ? qualifier : undefined, "update")
      if (predicate) {
        assertReadBeforeAssigned(node.table.name, predicate, onDuplicateKeyUpdate)
        onDuplicateKeyUpdate = onDuplicateKeyUpdate.map((u) => ({
          column: u.column,
          value: {
            type: "case",
            whens: [{ condition: predicate, result: u.value }],
            else_: col(u.column, node.source ? qualifier : undefined),
          },
        }))
      }
    }
    return scoped({ ...node, onConflict, onDuplicateKeyUpdate })
  }

  function transformMerge(node: MergeNode): MergeNode {
    if ((node.flags ?? 0) & QueryFlags.CaslAuthzApplied) return node
    const source =
      node.source.type === "table_ref"
        ? (deriveTable(scope, node.source, "read") ?? node.source)
        : node.source
    const qualifier = sourceName(node.target)
    const whens = node.whens.map((w) => {
      if (w.type === "not_matched") return w
      const predicate = scope.predicate(
        node.target,
        qualifier,
        w.action === "delete" ? "delete" : "update",
      )
      return predicate ? { ...w, condition: andInto(w.condition, predicate) } : w
    })
    return scoped({ ...node, source, whens })
  }

  return {
    name: "caslAuthz",
    targets: { tables: Object.keys(subjects), views: [...(config.unscopedViews ?? [])] },
    forViews: (v) => buildCasl(config, v),
    transformNode(node: ASTNode): ASTNode {
      guard?.(node)
      switch (node.type) {
        case "select":
          return transformSelect(node)
        case "update":
          return transformUpdate(node)
        case "delete":
          return transformDelete(node)
        case "insert":
          return transformInsert(node)
        case "merge":
          return transformMerge(node)
        default:
          return node
      }
    },
  }
}
