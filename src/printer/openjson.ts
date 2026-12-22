import type { ExpressionNode, JsonAccessNode } from "../ast/nodes.ts"
import { unsupportedForm } from "../dialect/features.ts"
import { InvalidExpressionError } from "../errors.ts"
import { quoteStringLiteral } from "../utils/security.ts"
import { pgJsonPathSegments } from "./base.ts"
import { assertRepeatable } from "./repeatable.ts"

/**
 * One key of a path. Digits in `->` are an array index; in `#>` PostgreSQL takes them for an index
 * or for a member name, whichever the container has.
 */
interface Step {
  readonly key: string
  readonly digits: "name" | "index" | "either"
}

function stepsOf(node: JsonAccessNode): Step[] {
  if (node.operator === "->" || node.operator === "->>") {
    const digits = /^\d+$/.test(node.path)
    return [
      {
        key: digits ? node.path.replace(/^0+(?=\d)/, "") : node.path,
        digits: digits ? "index" : "name",
      },
    ]
  }
  return pgJsonPathSegments(node.path).map((key) => {
    if (/^(?:-\d+|0\d+)$/.test(key)) {
      throw unsupportedForm("mssql", `the JSON path step ${JSON.stringify(key)}`, ["pg"])
    }
    return { key, digits: /^\d+$/.test(key) ? "either" : "name" }
  })
}

const member = (key: string): string => `.${JSON.stringify(key)}`

/**
 * `document -> … ->> key` as a scalar subquery over OPENJSON. `JSON_VALUE` is not used: it returns
 * NULL for an object, an array and a text of more than 4000 characters.
 *
 * @internal
 */
export function openJsonAccess(
  node: JsonAccessNode,
  print: (node: ExpressionNode) => string,
): string {
  const steps = stepsOf(node)
  let source = node.expr
  while (source.type === "json_access") {
    if (source.operator === "->>" || source.operator === "#>>") {
      throw new InvalidExpressionError(
        ".text() and .textPath() return text, which has no keys: use .at() or .atPath() for the steps before the last.",
      )
    }
    steps.unshift(...stepsOf(source))
    source = source.expr
  }
  const base = source
  assertRepeatable(base, "The document of a JSON access")
  const last = steps.pop()!
  if (last.key.endsWith(" ")) {
    throw unsupportedForm(
      "mssql",
      "a JSON key that ends in a space (SQL Server ignores trailing spaces when it compares)",
      ["pg", "mysql", "mariadb", "sqlite"],
    )
  }

  const literal = (path: string): string => quoteStringLiteral(path, "mssql")
  const container = (): { json: string; path: string } => {
    const document = `CASE WHEN ISJSON(${print(base)}) = 1 THEN ${print(base)} END`
    const walk = (upTo: number): { json: string; path: string } => {
      let at = upTo - 1
      while (at >= 0 && steps[at]!.digits !== "either") at--
      const plain = steps
        .slice(at + 1, upTo)
        .map((s) => (s.digits === "index" ? `[${s.key}]` : member(s.key)))
        .join("")
      if (at < 0) return { json: document, path: plain }
      const step = steps[at]!
      const element = walk(at)
      const asMember = walk(at)
      return {
        json: `COALESCE(JSON_QUERY(${element.json}, ${literal(`$${element.path}[${step.key}]`)}), JSON_QUERY(${asMember.json}, ${literal(`$${asMember.path}${member(step.key)}`)}))`,
        path: plain,
      }
    }
    return walk(steps.length)
  }

  const { json, path } = container()
  const from = path === "" ? `OPENJSON(${json})` : `OPENJSON(${json}, ${literal(`$${path}`)})`
  let where = `[key] = ${literal(last.key)}`
  if (last.digits === "index") {
    const again = container()
    where += ` AND LEFT(JSON_QUERY(${again.json}, ${literal(`$${again.path}`)}), 1) = N'['`
  }
  const value =
    node.operator === "->" || node.operator === "#>"
      ? `CASE [type] WHEN 0 THEN N'null' WHEN 1 THEN N'"' + STRING_ESCAPE([value], 'json') + N'"' ELSE [value] END`
      : "[value]"
  return `(SELECT ${value} FROM ${from} WHERE ${where})`
}
