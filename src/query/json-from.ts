import type { JsonFromNode, SelectNode } from "../ast/nodes.ts"
import { InvalidQueryError } from "../errors.ts"
import { Expression } from "./expression.ts"
import type { RowSource } from "./expression.ts"

function jsonFrom(kind: JsonFromNode["kind"], query: SelectNode, helper: string): JsonFromNode {
  if (query === null || typeof query !== "object" || query.type !== "select") {
    throw new InvalidQueryError(`${helper}() takes a SELECT`)
  }
  return Object.freeze({ type: "json_from", kind, query })
}

/**
 * The rows of a query as an array of objects in one column: the related rows of each row, in one
 * statement. Use it as an item of a select list; anywhere else it throws `InvalidQueryError`.
 *
 * Every nested value is the value a flat select of the same column returns, so a `bigint` stays
 * exact. An output that is not a column, an aggregate or a JSON function is what `JSON.parse`
 * reads: a number beyond 2^53 is rounded. The array is `[]` when no row matches, and its order is
 * undefined without `orderBy()`.
 *
 * When the query reads the same table as its parent, nothing tells the two apart in the
 * condition: use the relation form of `.with()`, or a derived table with its own alias.
 *
 * ```ts
 * import { jsonArrayFrom } from "sumak"
 *
 * db.selectFrom("users").select(({ users }) => ({
 *   id: users.id,
 *   posts: jsonArrayFrom(
 *     db
 *       .selectFrom("posts")
 *       .select("id", "title")
 *       .where(({ posts }) => posts.userId.eq(users.id))
 *       .orderBy("id"),
 *   ),
 * }))
 * // { id: number; posts: { id: number; title: string }[] }
 * ```
 */
export function jsonArrayFrom<O>(query: RowSource<O>): Expression<O[]> {
  return new Expression(jsonFrom("array", query.build(), "jsonArrayFrom"))
}

/**
 * The first row of a query as one object, or `null` when it has no row. `LIMIT 1` is added when the
 * query has no limit. The rules of {@link jsonArrayFrom} apply.
 *
 * ```ts
 * import { jsonObjectFrom } from "sumak"
 *
 * db.selectFrom("posts").select(({ posts }) => ({
 *   title: posts.title,
 *   author: jsonObjectFrom(
 *     db
 *       .selectFrom("users")
 *       .select("id", "name")
 *       .where(({ users }) => users.id.eq(posts.userId)),
 *   ),
 * }))
 * // { title: string; author: { id: number; name: string } | null }
 * ```
 */
export function jsonObjectFrom<O>(query: RowSource<O>): Expression<O | null> {
  const select = query.build()
  const { limit } = select
  if (limit?.type === "param") {
    throw new InvalidQueryError(
      "jsonObjectFrom() reads one row: its query cannot take a placeholder as limit",
    )
  }
  const several = limit?.type === "literal" && typeof limit.value === "number" && limit.value > 1
  const one: SelectNode =
    limit === undefined || several || select.withTies
      ? Object.freeze({
          ...select,
          limit:
            limit === undefined || several ? Object.freeze({ type: "literal", value: 1 }) : limit,
          withTies: undefined,
        })
      : select
  return new Expression(jsonFrom("object", one, "jsonObjectFrom"))
}
