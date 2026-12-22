import type { CTENode, SelectNode } from "../ast/nodes.ts"
import { outputName } from "../ast/output-name.ts"
import { ConflictingClausesError, InvalidArgumentError, InvalidQueryError } from "../errors.ts"
import { deepFreeze } from "./freeze.ts"
import { addedColumns } from "./map-names.ts"

type Names<R> = readonly (keyof R & string)[]

/** What `with()` takes after the query. */
export interface WithOptions<R> {
  readonly recursive?: boolean
  /**
   * `true` computes the query once, `false` lets the planner merge it. PostgreSQL and SQLite; the
   * other dialects throw.
   */
  readonly materialized?: boolean
  /** The column list after the name: the query's own column names, in its order. */
  readonly columns?: Names<NoInfer<R>>
}

/** `SEARCH`: adds a column that sorts the rows of a recursive query depth or breadth first. */
export interface SearchOptions<R, Set extends string = string> {
  readonly by: Names<R>
  readonly order: "depth" | "breadth"
  /** The name of the added column. */
  readonly set: Set
}

/** `CYCLE`: stops at a row whose `columns` were seen on the way to it. */
export interface CycleOptions<R, Set extends string = string, Path extends string = string> {
  readonly columns: Names<R>
  /** The name of the added boolean column: true on the row that closes a cycle. */
  readonly set: Set
  /** The name of the added column that holds the path. */
  readonly using: Path
}

/** What `withRecursive()` takes after the step. `search` and `cycle` are PostgreSQL only. */
export interface RecursiveOptions<
  R,
  Ord extends string = string,
  Cycle extends string = string,
  Path extends string = string,
> {
  readonly distinct?: boolean
  readonly search?: SearchOptions<R, Ord>
  readonly cycle?: CycleOptions<R, Cycle, Path>
}

/** The row of a recursive query, with the columns SEARCH and CYCLE add. */
export type RecursiveRow<R, Ord extends string, Cycle extends string, Path extends string> = R & {
  [K in Ord | Path]: unknown
} & { [K in Cycle]: boolean }

/** The names of the columns a query returns; `undefined` when it does not name them all. */
function outputsOf(query: SelectNode): string[] | undefined {
  const out: string[] = []
  for (const item of query.columns) {
    const name = outputName(item)
    if (name === undefined) return undefined
    out.push(name)
  }
  return out.length === 0 ? undefined : out
}

export function withCte(
  name: string,
  query: SelectNode,
  options: WithOptions<any> | undefined,
): CTENode {
  const { materialized, columns } = options ?? {}
  if (columns !== undefined) {
    const outputs = outputsOf(query)
    if (outputs === undefined) {
      throw new InvalidQueryError(
        `with("${name}"): columns needs a query that names its columns, not select *`,
      )
    }
    if (outputs.length !== columns.length || outputs.some((c, i) => c !== columns[i])) {
      throw new InvalidQueryError(
        `with("${name}"): columns is [${columns.join(", ")}] but the query returns [${outputs.join(", ")}]; rename a column in the query with .as()`,
      )
    }
  }
  return Object.freeze({
    name,
    query,
    recursive: options?.recursive === true,
    ...(materialized === undefined ? {} : { materialized: materialized === true }),
    ...(columns === undefined ? {} : { columns: Object.freeze([...columns]) as string[] }),
  })
}

export function withSearchAndCycle(
  cte: CTENode,
  options: RecursiveOptions<any> | undefined,
): CTENode {
  const { search, cycle } = options ?? {}
  if (search === undefined && cycle === undefined) return cte
  const outputs = outputsOf(cte.query)
  const known = (list: readonly string[], what: string): string[] => {
    if (!Array.isArray(list) || list.length === 0) {
      throw new InvalidArgumentError(`withRecursive("${cte.name}"): ${what} needs a column`)
    }
    for (const c of list as string[]) {
      if (typeof c !== "string" || (outputs !== undefined && !outputs.includes(c))) {
        throw new InvalidQueryError(
          `withRecursive("${cte.name}"): ${what} names "${String(c)}", which the query does not return`,
        )
      }
    }
    return [...list]
  }
  if (search !== undefined && search.order !== "depth" && search.order !== "breadth") {
    throw new InvalidArgumentError(
      `withRecursive("${cte.name}"): search.order is "depth" or "breadth"`,
    )
  }
  const result: CTENode = {
    ...cte,
    ...(search === undefined
      ? {}
      : { search: { by: known(search.by, "search.by"), order: search.order, set: search.set } }),
    ...(cycle === undefined
      ? {}
      : {
          cycle: {
            columns: known(cycle.columns, "cycle.columns"),
            set: cycle.set,
            using: cycle.using,
          },
        }),
  }
  const taken = new Set(outputs)
  for (const added of addedColumns(result)) {
    if (typeof added !== "string" || added === "") {
      throw new InvalidArgumentError(
        `withRecursive("${cte.name}"): a column that search or cycle adds needs a name`,
      )
    }
    if (taken.has(added)) {
      throw new ConflictingClausesError(
        `withRecursive("${cte.name}"): the column "${added}" exists already; give search and cycle new names`,
      )
    }
    taken.add(added)
  }
  return deepFreeze(result)
}
