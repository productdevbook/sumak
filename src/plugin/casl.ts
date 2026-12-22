import { col } from "../ast/expression.ts"
import type {
  ASTNode,
  DeleteNode,
  ExpressionNode,
  InsertNode,
  MergeNode,
  SelectNode,
  TableRefNode,
  UpdateNode,
} from "../ast/nodes.ts"
import { QueryFlags } from "../ast/nodes.ts"
import { ASTWalker } from "../ast/walker.ts"
import { buildWhereNode, ForbiddenByCaslError } from "../casl/where.ts"
import type { AbilityLike } from "../casl/where.ts"
import { RowScopeError } from "../errors.ts"
import { currentBinding, currentContext } from "./late-bound.ts"
import {
  andInto,
  deriveTable,
  keepsItself,
  qualifyColumns,
  scopeDmlSources,
  scopeSelectSources,
  searchTablesOver,
  sourceName,
  viewGuard,
  withSearchTables,
} from "./row-scope.ts"
import type { ScopeAction, SearchTables } from "./row-scope.ts"
import { tableKey } from "./table-key.ts"
import type { TableKeys } from "./table-key.ts"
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
 *   2. Walk `ability.rulesFor(mappedAction, subject)` and compose the
 *      condition the same way CASL's own `rulesToAST` does (`can` rules
 *      OR'd, each one AND-NOT the `cannot` rules of higher priority).
 *   3. If no `can` rule applies (forbidden), throw
 *      {@link ForbiddenByCaslError} unless `onForbidden: "empty"` is
 *      set — then inject a false predicate instead.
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
   * called while a query compiles to fetch the current request's
   * ability. The rules decide the SQL, so a `toCompiled()` query on such an
   * instance compiles again at every call.
   *
   * Passing a function is the recommended pattern when you reuse a
   * single sumak instance across multiple requests (a pooled DB
   * connection, a serverless handler that survives between
   * invocations). The factory typically reads from an
   * `AsyncLocalStorage` populated at the request boundary:
   *
   * ```ts
   * import { AsyncLocalStorage } from "node:async_hooks"
   * import { MissingContextError, caslAuthz, sumak } from "sumak"
   * import type { AbilityLike } from "sumak"
   * import { pgDialect } from "sumak/pg"
   *
   * declare function buildAbility(user: unknown): AbilityLike
   *
   * const abilityCtx = new AsyncLocalStorage<AbilityLike>()
   *
   * const db = sumak({
   *   dialect: pgDialect(),
   *   schema,
   *   plugins: [
   *     caslAuthz({
   *       ability: () => {
   *         const a = abilityCtx.getStore()
   *         if (!a) throw new MissingContextError("no ability in context — request middleware missing?")
   *         return a
   *       },
   *       subjects: { posts: "Post" },
   *     }),
   *   ],
   * })
   *
   * // request handler
   * abilityCtx.run(buildAbility({ id: 1 }), () => db.selectFrom("posts").select("id").toSQL())
   * ```
   *
   * The factory also receives what `db.withContext()` was given, which needs no
   * `AsyncLocalStorage`: `ability: (ctx) => ctx.ability`.
   *
   * Anything with a `rulesFor(action, subject)` method satisfies
   * {@link AbilityLike} — `PureAbility`, `MongoAbility`, `Ability`,
   * `@casl/prisma`, `@casl/mongoose`, etc. all work.
   */
  readonly ability: AbilityLike | ((context: any) => AbilityLike)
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
   * What to do when the ability has no `can` rule for a table in
   * `subjects`:
   *
   *   - `"throw"` (default): throw {@link ForbiddenByCaslError} at
   *     compile time. Matches `@casl/prisma` semantics. Safer —
   *     silent authz failures are classic bugs.
   *   - `"empty"`: inject a false predicate (`FALSE`, `(1=0)` on SQL
   *     Server); the query succeeds with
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
 * import { caslAuthz, multiTenant, sumak } from "sumak"
 * import type { AbilityLike } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * declare const ability: AbilityLike
 * declare const ctx: { tenantId: number }
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   plugins: [
 *     caslAuthz({
 *       ability,
 *       subjects: { posts: "Post", users: "User" },
 *       onForbidden: "throw",
 *     }),
 *     // Register multiTenant after caslAuthz: authz first, tenancy narrows further.
 *     multiTenant({ tables: ["posts", "users"], tenantId: () => ctx.tenantId }),
 *   ],
 * })
 *
 * // Every SELECT on "posts" picks up the CASL WHERE and the tenant filter.
 * db.selectFrom("posts").select("id").toSQL()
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

function buildCasl<DB>(
  config: CaslAuthzConfig<DB>,
  views?: PluginViews,
  known?: TableKeys,
  search?: SearchTables,
): SumakPlugin {
  const subjects = new Map(
    Object.entries(config.subjects as Readonly<Record<string, string | undefined>>).flatMap(
      ([table, subject]) => (subject === undefined ? [] : [[table, subject] as const]),
    ),
  )
  const keys: TableKeys = known ?? new Set(subjects.keys())
  const keyOf = (ref: TableRefNode): string => tableKey(ref, keys)
  const selectAction = config.actions?.select ?? "read"
  const updateAction = config.actions?.update ?? "update"
  const deleteAction = config.actions?.delete ?? "delete"
  const onForbidden = config.onForbidden ?? "throw"

  const abilityFactory = config.ability
  const resolveAbility = (table: string): AbilityLike => {
    if (typeof abilityFactory !== "function") return abilityFactory
    const binding = currentBinding()
    if (binding) binding.perCall = true
    const ability: AbilityLike | null | undefined = abilityFactory(currentContext())
    if (typeof ability?.rulesFor !== "function") {
      const got = ability === undefined || ability === null ? String(ability) : typeof ability
      throw new RowScopeError({
        plugin: "caslAuthz",
        table,
        reason: `ability() returned ${got}`,
      })
    }
    return ability
  }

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
    const subject = subjects.get(table)
    if (subject === undefined) return undefined
    const node = buildWhereNode(resolveAbility(table), actionNames[action], subject)
    if (node === null) {
      if (onForbidden === "empty") return { type: "literal", value: false }
      throw new ForbiddenByCaslError(actionNames[action], subject)
    }
    if (node.type === "literal" && node.value === true) return undefined
    return node
  }

  const governed = new Set([
    ...subjects.keys(),
    ...searchTablesOver(search, (key) => subjects.has(key)),
  ])
  const scope = withSearchTables(
    {
      plugin: "caslAuthz",
      flag: QueryFlags.CaslAuthzApplied,
      predicate(table, qualifier, action) {
        const predicate = whereFor(keyOf(table), action)
        return predicate && qualifyColumns(predicate, qualifier)
      },
    },
    search,
    keyOf,
  )

  const guard =
    views &&
    viewGuard({
      plugin: "caslAuthz",
      option: "`subjects`",
      scoped: (name) => governed.has(name),
      scopedNames: [...subjects.keys()],
      accepted: config.unscopedViews ?? [],
      views,
      keys,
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
    if (node.insertMode === "INSERT OR REPLACE" && subjects.has(keyOf(node.table))) {
      throw new RowScopeError({
        plugin: "caslAuthz",
        table: keyOf(node.table),
        reason: "INSERT OR REPLACE deletes the conflicting row without checking the delete rule",
      })
    }
    const qualifier = sourceName(node.table)
    let onConflict = node.onConflict
    if (onConflict && onConflict.action !== "nothing") {
      const predicate = scope.predicate(node.table, qualifier, "update", true)
      if (predicate) {
        onConflict = { ...onConflict, where: andInto(onConflict.where, predicate) }
      }
    }
    let onDuplicateKeyUpdate = node.onDuplicateKeyUpdate
    if (onDuplicateKeyUpdate && onDuplicateKeyUpdate.length > 0) {
      const predicate = scope.predicate(
        node.table,
        node.source ? qualifier : undefined,
        "update",
        true,
      )
      if (predicate) {
        assertReadBeforeAssigned(keyOf(node.table), predicate, onDuplicateKeyUpdate)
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
        true,
      )
      return predicate ? { ...w, condition: andInto(w.condition, predicate) } : w
    })
    return scoped({ ...node, source, whens })
  }

  return {
    name: "caslAuthz",
    targets: {
      tables: Object.keys(config.subjects as object),
      views: [...(config.unscopedViews ?? [])],
    },
    rowScope: { plugin: "caslAuthz", tables: [...governed] },
    forTables: (tables) => buildCasl(config, views, tables),
    forViews: (v) => buildCasl(config, v, known),
    forSearchTables: (tables) => buildCasl(config, views, known, tables),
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
