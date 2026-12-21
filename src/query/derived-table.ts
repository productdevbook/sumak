import type { SelectNode, SubqueryNode, TableFunctionNode, ValuesClauseNode } from "../ast/nodes.ts"

export class DerivedTable<A extends string, R> {
  declare readonly __row: R
  readonly alias: A
  readonly node: SubqueryNode | ValuesClauseNode | TableFunctionNode

  constructor(alias: A, source: SelectNode | ValuesClauseNode | TableFunctionNode) {
    this.alias = alias
    this.node =
      source.type === "select"
        ? Object.freeze({ type: "subquery", query: source, alias })
        : Object.freeze(source)
  }
}
