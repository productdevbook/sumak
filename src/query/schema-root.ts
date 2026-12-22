import type { CreateFunctionNode } from "../ast/ddl-nodes.ts"
import { param as rawParam } from "../ast/expression.ts"
import type { ExpressionNode } from "../ast/nodes.ts"
import type { TypedFunction } from "../builder/ddl/function.ts"
import type { AnySchema } from "../schema/define-schema.ts"
import { functionKeys } from "../schema/define-schema.ts"
import type { ReadableDb } from "../schema/schema-types.ts"
import type { SQLDialect } from "../types.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import type { QueryContext } from "./context.ts"
import { Expression, isExpressionValue } from "./expression.ts"
import type { ExpressionLike } from "./expression.ts"
import { QueryRoot } from "./select.ts"

type Arg<T> = T | ExpressionLike<T>

/** The functions of a schema as typed calls: `fn.priceWithTax({ net: posts.price })` is an `Expression<number>`. */
export type FnCalls<F> = {
  readonly [K in keyof F]: F[K] extends TypedFunction<infer Args, infer Ret>
    ? (args: { readonly [A in keyof Args]: Arg<Args[A]> }) => Expression<Ret>
    : never
}

function callNode(fn: CreateFunctionNode, args: Readonly<Record<string, unknown>>): ExpressionNode {
  const nodes: ExpressionNode[] = []
  for (const spec of fn.args) {
    const value = args[spec.name]
    if (value === undefined) continue
    nodes.push(isExpressionValue(value) ? value.node : Object.freeze(rawParam(0, value)))
  }
  const quote = (name: string): string => quoteIdentifier(name, "pg")
  return Object.freeze({
    type: "function_call",
    name: fn.schema ? `${quote(fn.schema)}.${quote(fn.name)}` : fn.name,
    args: nodes,
    byName: true,
  })
}

function callsOf(fns: Readonly<Record<string, CreateFunctionNode>>): unknown {
  const calls: Record<string, (args: Readonly<Record<string, unknown>>) => Expression<unknown>> = {}
  for (const [key, node] of Object.entries(fns)) {
    calls[key] = (args) => new Expression<unknown>(callNode(node, args ?? {}))
  }
  return Object.freeze(calls)
}

/** A `QueryRoot` that also carries the schema's functions as `fn`. */
export class SchemaRoot<D, F, Dia extends SQLDialect = SQLDialect, Source = any> extends QueryRoot<
  D,
  Dia,
  Source
> {
  readonly fn: FnCalls<F>

  constructor(ctx: QueryContext, fns: Readonly<Record<string, CreateFunctionNode>> = {}) {
    super(ctx)
    this.fn = callsOf(fns) as FnCalls<F>
  }
}

/** The query root for a schema: its tables and views to select from, its functions as `fn`. */
export function schemaRoot<S extends AnySchema>(
  schema: S,
  ctx: QueryContext,
): SchemaRoot<ReadableDb<S>, S["__fns"]> {
  return new SchemaRoot<ReadableDb<S>, S["__fns"]>(ctx, functionKeys(schema))
}
