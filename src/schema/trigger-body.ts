import type { CreateTriggerNode } from "../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import type { DialectLike } from "../dialect/types.ts"

/** The statements a trigger runs on a database without trigger functions; MariaDB takes those of MySQL. */
export function triggerBody(
  { body }: CreateTriggerNode,
  dialect: DialectLike,
): readonly ExpressionNode[] | undefined {
  const engine = typeof dialect === "string" ? dialect : dialect.engine
  if (engine === "pg") return undefined
  return engine === "mariadb" ? (body?.mariadb ?? body?.mysql) : body?.[engine]
}

/** The trigger with what `dialect` runs of it, so that a body for another one is no difference. */
export function triggerFor(
  node: CreateTriggerNode,
  dialect: DialectLike | undefined,
): CreateTriggerNode {
  if (dialect === undefined) return node
  const name = typeof dialect === "string" ? dialect : dialect.name
  const { body: _body, ...rest } = node
  if (name === "pg") return rest
  const { functionSchema: _schema, functionArgs: _args, ...own } = rest
  const body = triggerBody(node, dialect)
  return {
    ...own,
    functionName: "",
    ...(name === "mssql" ? { forEach: "STATEMENT" as const } : {}),
    ...(body === undefined ? {} : { body: { [name]: body } }),
  }
}
