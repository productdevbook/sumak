import type {
  MergeNode,
  MergeWhenMatched,
  MergeWhenNotMatched,
  MergeWhenNotMatchedBySource,
} from "../ast/nodes.ts"
import { assertNever } from "../errors.ts"
import { quoteAlias, quoteIdentifier } from "../utils/identifier.ts"
import { BasePrinter } from "./base.ts"

/**
 * The printer of the databases that have `MERGE`: PostgreSQL and SQL Server.
 *
 * @internal
 */
export class MergingPrinter extends BasePrinter {
  protected override printMerge(node: MergeNode): string {
    const parts: string[] = []

    if (node.ctes.length > 0) {
      parts.push(this.printCTEs(node.ctes))
    }

    parts.push(this.line("MERGE INTO"), this.printTableRef(node.target))
    parts.push(this.line("USING"))

    if (node.source.type === "subquery") {
      // MERGE carries its own `sourceAlias`; emitting the subquery's
      // inner alias too produces invalid `... AS "s" AS "s"`. Print
      // the subquery body without its alias, then append the
      // canonical `AS <sourceAlias>`.
      parts.push(this.printSubquery({ ...node.source, alias: undefined }))
    } else {
      parts.push(this.printTableRef(node.source))
    }

    parts.push("AS", quoteAlias(node.sourceAlias, this.dialect))
    parts.push(this.line("ON"), this.printPredicate(node.on))

    for (const when of node.whens) {
      if (when.type === "matched") {
        parts.push(this.line(this.printMergeWhenMatched(when)))
      } else if (when.type === "not_matched") {
        parts.push(this.line(this.printMergeWhenNotMatched(when)))
      } else if (when.type === "not_matched_by_source") {
        parts.push(this.line(this.printMergeWhenNotMatchedBySource(when)))
      } else {
        assertNever(when, "printMerge")
      }
    }

    if (node.returning.length > 0) {
      this.requires("MERGE_RETURNING")
      parts.push(this.line("RETURNING"), this.printReturning(node.returning))
    }

    return this.joinClauses(parts)
  }

  protected printMergeWhenMatched(when: MergeWhenMatched): string {
    const parts: string[] = ["WHEN MATCHED"]
    if (when.condition) {
      parts.push("AND", this.printPredicate(when.condition))
    }
    if (when.action === "delete") {
      parts.push("THEN DELETE")
    } else {
      parts.push("THEN UPDATE SET")
      const sets = (when.set ?? []).map(
        (s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
      )
      parts.push(sets.join(", "))
    }
    return parts.join(" ")
  }

  protected printMergeWhenNotMatched(when: MergeWhenNotMatched): string {
    const parts: string[] = ["WHEN NOT MATCHED"]
    if (when.condition) {
      parts.push("AND", this.printPredicate(when.condition))
    }
    parts.push("THEN INSERT")
    parts.push(`(${when.columns.map((c) => quoteIdentifier(c, this.dialect)).join(", ")})`)
    parts.push(`VALUES (${when.values.map((v) => this.printExpression(v)).join(", ")})`)
    return parts.join(" ")
  }

  protected printMergeWhenNotMatchedBySource(when: MergeWhenNotMatchedBySource): string {
    const parts: string[] = ["WHEN NOT MATCHED BY SOURCE"]
    if (when.condition) {
      parts.push("AND", this.printPredicate(when.condition))
    }
    if (when.action === "delete") {
      parts.push("THEN DELETE")
    } else {
      parts.push("THEN UPDATE SET")
      const sets = (when.set ?? []).map(
        (s) => `${quoteIdentifier(s.column, this.dialect)} = ${this.printExpression(s.value)}`,
      )
      parts.push(sets.join(", "))
    }
    return parts.join(" ")
  }
}
