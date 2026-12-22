import { outputAt, textOf } from "./columns.ts"
import type { Relations, Scope } from "./columns.ts"
import { isNode, listOf, nodesOf } from "./node-tree.ts"
import type { TreeNode, TreeValue } from "./node-tree.ts"

const MERGE = "5"
const FULL_JOIN = "2"
/** `count(*)` and `count("any")` in `pg_proc`. */
const COUNT: ReadonlySet<string | undefined> = new Set(["2803", "2147"])

/** `rtekind` of the entries a column can be followed into. */
const RELATION = "0"
const SUBQUERY = "1"
const JOIN = "2"
const CTE = "6"
const GROUP = "9"

function branches(setOperation: TreeNode): string[] {
  return [setOperation.fields.get("larg"), setOperation.fields.get("rarg")].flatMap((side) => {
    if (!isNode(side)) return []
    return side.node === "SETOPERATIONSTMT" ? branches(side) : [textOf(side, "rtindex") ?? ""]
  })
}

function rangeEntry(query: TreeNode, at: string | undefined): TreeNode | undefined {
  return nodesOf(query.fields.get("rtable"))[Number(at) - 1]
}

function outer(scope: Scope, levels: string | undefined): Scope | undefined {
  let at: Scope | undefined = scope
  for (let i = Number(levels); i > 0; i--) at = at?.parent
  return at
}

/** Tells which result columns can never be null; what it cannot prove, it does not claim. */
export class NullProof {
  readonly #relations: Relations

  constructor(relations: Relations) {
    this.#relations = relations
  }

  /** Whether the output with number `at` of the query is proven not to be null. */
  output(scope: Scope, at: string): boolean {
    const { query } = scope
    const setOperation = query.fields.get("setOperations")
    if (isNode(setOperation)) {
      return branches(setOperation).every((branch) => {
        const inner = rangeEntry(query, branch)?.fields.get("subquery")
        return isNode(inner) && this.output({ query: inner, parent: scope }, at)
      })
    }
    const expression = outputAt(query, at)?.fields.get("expr")
    // The tree does not mark what the outer join of MERGE makes null.
    if (textOf(query, "commandType") === MERGE) {
      return isNode(expression) && expression.node === "MERGESUPPORTFUNC"
    }
    return this.#proven(expression, scope)
  }

  #proven(value: TreeValue | undefined, scope: Scope): boolean {
    if (!isNode(value)) return false
    switch (value.node) {
      case "VAR":
        return this.#column(value, scope)
      case "CONST":
        return textOf(value, "constisnull") === "false"
      case "AGGREF":
        return COUNT.has(textOf(value, "aggfnoid"))
      case "WINDOWFUNC":
        return COUNT.has(textOf(value, "winfnoid"))
      case "COALESCEEXPR":
        return listOf(value.fields.get("args")).some((arg) => this.#proven(arg, scope))
      default:
        return false
    }
  }

  /** `fullJoin` is the join whose COALESCE the column is in: it never makes both arguments null. */
  #column(variable: TreeNode, at: Scope, fullJoin?: string): boolean {
    // `(b)` is the empty set; anything after the letter is an outer join or a grouping set.
    const nulledBy = listOf(variable.fields.get("varnullingrels")).slice(1)
    if (nulledBy.some((join) => join !== fullJoin)) return false
    if ((textOf(variable, "varreturningtype") ?? "0") !== "0") return false
    const scope = outer(at, textOf(variable, "varlevelsup"))
    const number = textOf(variable, "varattno")
    const entry = scope && rangeEntry(scope.query, textOf(variable, "varno"))
    if (scope === undefined || entry === undefined || number === undefined) return false
    switch (textOf(entry, "rtekind")) {
      case RELATION: {
        const relation = this.#relations.get(textOf(entry, "relid") ?? "")
        if (relation?.query !== undefined) {
          // RETURNING of a write to a view is the row its INSTEAD OF trigger made up.
          const written = textOf(scope.query, "resultRelation") === textOf(variable, "varno")
          return !written && this.output({ query: relation.query }, number)
        }
        return relation?.columns.get(number)?.notNull === true
      }
      case SUBQUERY: {
        const inner = entry.fields.get("subquery")
        return isNode(inner) && this.output({ query: inner, parent: scope }, number)
      }
      case JOIN:
        return this.#merged(entry, number, scope, textOf(variable, "varno")!)
      case CTE:
        return this.#commonTable(entry, number, scope)
      case GROUP:
        return this.#proven(listOf(entry.fields.get("groupexprs"))[Number(number) - 1], scope)
      default:
        return false
    }
  }

  /** A column of USING. A FULL JOIN has either side missing, so there both must be proven. */
  #merged(join: TreeNode, number: string, scope: Scope, at: string): boolean {
    const value = listOf(join.fields.get("joinaliasvars"))[Number(number) - 1]
    if (textOf(join, "jointype") !== FULL_JOIN) return this.#proven(value, scope)
    return (
      isNode(value) &&
      value.node === "COALESCEEXPR" &&
      listOf(value.fields.get("args")).every((arg) =>
        isNode(arg) && arg.node === "VAR" ? this.#column(arg, scope, at) : this.#proven(arg, scope),
      )
    )
  }

  #commonTable(entry: TreeNode, number: string, at: Scope): boolean {
    const scope = outer(at, textOf(entry, "ctelevelsup"))
    const name = textOf(entry, "ctename")
    const table =
      scope && nodesOf(scope.query.fields.get("cteList")).find((c) => textOf(c, "ctename") === name)
    const inner = table?.fields.get("ctequery")
    if (scope === undefined || !isNode(inner)) return false
    if (textOf(table!, "cterecursive") !== "false") return false
    return this.output({ query: inner, parent: scope }, number)
  }
}
