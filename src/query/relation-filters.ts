import { and, col, eq, exists, lit } from "../ast/expression.ts"
import { count } from "../ast/function-nodes.ts"
import { createSelectNode } from "../ast/nodes.ts"
import type { ASTNode, CTENode, ColumnRefNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { unwrapPredicate } from "../ast/typed-expression.ts"
import { unsupportedForm } from "../dialect/features.ts"
import { InvalidArgumentError, InvalidQueryError } from "../errors.ts"
import { schemaTableKeys } from "../plugin/table-key.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { relationsOf } from "../schema/relations.ts"
import type { Relation } from "../schema/relations.ts"
import type { SelectRow } from "../schema/types.ts"
import { quote } from "../utils/quote.ts"
import { parseTableRef } from "../utils/table-ref.ts"
import { Expression, isExpressionValue } from "./expression.ts"
import type { ExpressionLike } from "./expression.ts"
import { deepFreeze } from "./freeze.ts"
import { scopeSources } from "./known-columns.ts"
import { statementRefs } from "./scope-resolve.ts"
import { tableProxies } from "./scope.ts"
import type { Tables } from "./scope.ts"

/**
 * The conditions on one relation, made by {@link relations}. `parent` is the columns of the table
 * the relation starts from, as the callback of the query gets them. `where` narrows the related
 * rows; it gets them under the name of the relation.
 *
 * ```ts
 * import type { RelationFilter } from "sumak"
 *
 * type Row = { id: number }
 * const without = (posts: RelationFilter<Row, Row, "posts">) => posts.notExists
 * ```
 */
export interface RelationFilter<Row, Target, N extends string> {
  /** Whether at least one related row matches: `EXISTS (SELECT 1 FROM ...)`. */
  exists(
    parent: { readonly [K in keyof Row & string]: ExpressionLike<Row[K] | null> },
    where?: (tables: Tables<{ readonly [K in N]: Target }>) => ExpressionLike<boolean | null>,
  ): Expression<boolean>
  /** Whether no related row matches, also when there is no related row at all. */
  notExists(
    parent: { readonly [K in keyof Row & string]: ExpressionLike<Row[K] | null> },
    where?: (tables: Tables<{ readonly [K in N]: Target }>) => ExpressionLike<boolean | null>,
  ): Expression<boolean>
  /** The number of related rows that match, 0 when none does. */
  count(
    parent: { readonly [K in keyof Row & string]: ExpressionLike<Row[K] | null> },
    where?: (tables: Tables<{ readonly [K in N]: Target }>) => ExpressionLike<boolean | null>,
  ): Expression<number>
}

/**
 * What {@link relations} returns: for each table of the schema, its relations by name.
 *
 * ```ts
 * import type { RelationFilters, Schema } from "sumak"
 *
 * type TablesWithRelations<S extends Schema> = keyof RelationFilters<S>
 * ```
 */
export type RelationFilters<S extends AnySchema> = {
  readonly [T in keyof S["__relations"] & string]: {
    readonly [N in keyof S["__relations"][T] & string]: S["__relations"][T][N] extends Relation<
      any,
      infer To,
      any
    >
      ? RelationFilter<
          SelectRow<S["__db"], T & keyof S["__db"]>,
          SelectRow<S["__db"] & S["__computed"], To & keyof S["__db"]>,
          N
        >
      : never
  }
}

/** The aliases around the callback that runs now, so that a nested relation takes another one. */
let enclosing: readonly string[] = []

/**
 * Never the name of a table, so a join or a subquery the caller writes under that name keeps its
 * meaning. Compared without case: SQLite and MySQL do not tell such aliases apart.
 */
function freeAlias(name: string, around: readonly string[], schema: AnySchema): string {
  const used = new Set(around.map((alias) => alias.toLowerCase()))
  for (const key of schemaTableKeys(schema) ?? []) {
    used.add(key.slice(key.indexOf(".") + 1).toLowerCase())
  }
  let n = 1
  while (used.has(`${name}_${n}`.toLowerCase())) n++
  return `${name}_${n}`
}

const sameName = (a: string | undefined, b: string): boolean => a?.toLowerCase() === b.toLowerCase()

const hasSource = (statement: ASTNode, alias: string): boolean =>
  (statement.type === "merge" && sameName(statement.sourceAlias, alias)) ||
  statementRefs(statement).some((ref) =>
    sameName(ref?.alias ?? (ref?.type === "table_ref" ? ref.name : undefined), alias),
  )

/** Whether `child`, a query inside `statement`, can name the sources of `statement`. */
function seesSources(statement: ASTNode, child: ASTNode): boolean {
  if (statement.type === "insert") return statement.source !== child
  if (statement.type === "select") {
    for (let arm = statement.setOp; arm !== undefined; arm = arm.left) {
      if (arm.query === child) return false
    }
  }
  if ("ctes" in statement && statement.ctes.some((cte) => cte.query === child)) return false
  const lateral =
    "joins" in statement &&
    statement.joins.some(
      (join) =>
        join.lateral === true && join.table.type === "subquery" && join.table.query === child,
    )
  return (
    lateral ||
    !statementRefs(statement).some((ref) => ref?.type === "subquery" && ref.query === child)
  )
}

/** The CTEs of `statement` that a name inside `child` can mean. */
function ctesFor(
  statement: ASTNode,
  child: ASTNode,
  engine: string | undefined,
): readonly CTENode[] {
  if (!("ctes" in statement)) return []
  const { ctes } = statement
  const at = ctes.findIndex((cte) => cte.query === child)
  if (at < 0 || engine === "sqlite" || ctes.some((cte) => cte.recursive)) return ctes
  return ctes.slice(0, engine === "mssql" ? at + 1 : at)
}

/** Whether a query below `value` that the caller wrote has a source named `alias`. */
function hidesAlias(value: unknown, alias: string): boolean {
  if (typeof value !== "object" || value === null) return false
  if (Array.isArray(value)) return value.some((item) => hidesAlias(item, alias))
  const node = value as ASTNode
  if (node.type === "param") return false
  if (node.type === "raw") return hidesAlias(node.exprs, alias)
  if (node.type === "select" && node.guard === undefined && hasSource(node, alias)) return true
  return Object.values(node).some((child) => hidesAlias(child, alias))
}

function guardOf(name: string): NonNullable<SelectNode["guard"]> {
  return (self, around, engine) => {
    const { from } = self
    if (from?.type !== "table_ref") return
    const alias = from.alias!
    const path = [...around, self]
    let written = hidesAlias(self.where, alias)
    let direct = true
    for (let i = around.length - 1; i >= 0; i--) {
      const statement = path[i]!
      const child = path[i + 1]!
      const shadow =
        from.schema === undefined &&
        ctesFor(statement, child, engine).some((cte) =>
          engine === "pg" ? cte.name === from.name : sameName(cte.name, from.name),
        )
      if (shadow) {
        throw new InvalidQueryError(
          `the relation ${quote(name)} reads the table ${quote(from.name)}, and a CTE of this statement has that name: rename the CTE`,
        )
      }
      const sees = seesSources(statement, child)
      direct &&= sees
      const own = statement.type === "select" && statement.guard !== undefined
      if (sees && !own && hasSource(statement, alias)) written = true
      if (
        engine === "mysql" &&
        direct &&
        (statement.type === "update" || statement.type === "delete") &&
        statement.table.name === from.name &&
        statement.table.schema === from.schema
      ) {
        throw unsupportedForm(
          "mysql",
          `the relation ${quote(name)} in ${statement.type === "update" ? "an UPDATE" : "a DELETE"} of the table it reads, ${quote(from.name)} (error 1093; select the keys with a query first and write by them)`,
          ["pg", "mariadb", "sqlite", "mssql"],
        )
      }
    }
    if (written) {
      throw new InvalidQueryError(
        `the alias ${quote(alias)} is the one the relation ${quote(name)} gets in this statement: use another alias`,
      )
    }
  }
}

type QualifiedColumn = ColumnRefNode & { readonly table: string }

function parentColumn(parent: unknown, key: string, method: string): QualifiedColumn {
  const value: unknown =
    typeof parent === "object" && parent !== null
      ? (parent as Record<string, unknown>)[key]
      : undefined
  const node = isExpressionValue(value) ? value.node : undefined
  if (node?.type !== "column_ref" || node.table === undefined) {
    throw new InvalidArgumentError(
      `${method}() takes the columns of the table the relation starts from, as the callback of the query gets them`,
    )
  }
  return node as QualifiedColumn
}

function related(
  schema: AnySchema,
  name: string,
  relation: Relation,
  item: ExpressionNode,
  method: string,
  parent: unknown,
  where: ((tables: any) => unknown) | undefined,
): SelectNode {
  const from = relation.from.map((key) => parentColumn(parent, key, method))
  const outer = enclosing
  const around = [...outer, from[0]!.table]
  const alias = freeAlias(name, around, schema)
  const table = parseTableRef(relation.table, alias)
  let condition: ExpressionNode = relation.to
    .map((key, i) => eq(col(key, alias), from[i]!))
    .reduce((left, right) => and(left, right))
  if (where !== undefined) {
    const tables = tableProxies(scopeSources([table], schema, [])) as Record<string, unknown>
    enclosing = [...around, alias]
    try {
      const own = unwrapPredicate(where({ [name]: tables[alias] }), `${method}(callback)`)
      condition = and(condition, own)
    } finally {
      enclosing = outer
    }
  }
  return {
    ...createSelectNode(),
    columns: [item],
    from: table,
    where: condition,
    guard: guardOf(name),
  }
}

function filterOf(
  schema: AnySchema,
  name: string,
  relation: Relation,
): RelationFilter<any, any, string> {
  const query = (
    item: ExpressionNode,
    method: string,
    parent: unknown,
    where: ((tables: any) => unknown) | undefined,
  ): SelectNode => related(schema, name, relation, item, `${name}.${method}`, parent, where)
  return Object.freeze({
    exists: (parent, where) =>
      new Expression<boolean>(deepFreeze(exists(query(lit(1), "exists", parent, where)))),
    notExists: (parent, where) =>
      new Expression<boolean>(deepFreeze(exists(query(lit(1), "notExists", parent, where), true))),
    count: (parent, where) =>
      new Expression<number>(
        deepFreeze({ type: "subquery", query: query(count(), "count", parent, where) }),
      ),
  } satisfies RelationFilter<any, any, string>)
}

/**
 * Filters, counts and orders by the rows a relation leads to. The relations are the ones
 * `defineSchema()` declares, by table and name; each has `exists`, `notExists` and `count`, which
 * are expressions: use them in `where()`, `select()`, `orderBy()`, `having()`, and in the `where()`
 * of an update or a delete.
 *
 * The first argument is the columns of the table the relation starts from, so an alias or a joined
 * table works as well. The callback gets the related rows under the name of the relation, and can
 * go on to their relations. In the SQL that name ends in a number, `"posts_1"`, so it is never the
 * name of a table. `multiTenant`, `caslAuthz` and `softDelete` filter the related rows like every
 * other table. A CTE with the name of a related table, and a source of your own with the alias of
 * the relation, throw `InvalidQueryError` when the statement is compiled. MySQL cannot read the
 * table an UPDATE or a DELETE changes, so a relation to that table is refused there.
 *
 * `const { users: ofUser } = relations(schema)` makes the calls shorter: `ofUser.posts.exists(users)`.
 *
 * ```ts
 * import { defineSchema, integer, relations, serial, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * const schema = defineSchema({
 *   tables: {
 *     users: { id: serial().primaryKey() },
 *     posts: {
 *       id: serial().primaryKey(),
 *       userId: integer().notNull(),
 *       views: integer().notNull(),
 *     },
 *   },
 *   relations: ({ many }) => ({
 *     users: { posts: many("posts", { from: "id", to: "userId" }) },
 *   }),
 * })
 * const db = sumak({ dialect: pgDialect(), schema })
 * const related = relations(schema)
 *
 * db.selectFrom("users")
 *   .select("id")
 *   .where(({ users }) => related.users.posts.exists(users, ({ posts }) => posts.views.gt(100)))
 *   .toSQL()
 * // SELECT "id" FROM "users" WHERE (EXISTS (SELECT 1 FROM "posts" AS "posts_1"
 * //   WHERE (("posts_1"."userId" = "users"."id") AND ("posts_1"."views" > $1))))
 * // params: [100]
 *
 * db.selectFrom("users")
 *   .select("id")
 *   .orderBy(({ users }) => related.users.posts.count(users).desc())
 *   .toSQL()
 * // SELECT "id" FROM "users" ORDER BY (SELECT COUNT(*) FROM "posts" AS "posts_1"
 * //   WHERE ("posts_1"."userId" = "users"."id")) DESC
 * ```
 */
export function relations<S extends AnySchema>(schema: S): RelationFilters<S> {
  const tables: Record<string, Readonly<Record<string, RelationFilter<any, any, string>>>> = {}
  for (const [table, known] of Object.entries(relationsOf(schema))) {
    const filters: Record<string, RelationFilter<any, any, string>> = {}
    for (const [name, relation] of Object.entries(known)) {
      filters[name] = filterOf(schema, name, relation)
    }
    tables[table] = Object.freeze(filters)
  }
  return Object.freeze(tables) as unknown as RelationFilters<S>
}
