import type { CreateFunctionNode, CreatePolicyNode, CreateTriggerNode } from "../ast/ddl-nodes.ts"
import type { ExpressionNode, RawNode } from "../ast/nodes.ts"
import type { Expression as BrandedExpression } from "../ast/typed-expression.ts"
import { CreatePolicyBuilder } from "../builder/ddl/policy.ts"
import { CreateTriggerBuilder } from "../builder/ddl/trigger.ts"
import { InvalidSchemaError } from "../errors.ts"
import type { ExpressionLike, RowSource } from "../query/expression.ts"

/** A materialized view: the query, and whether it is filled when it is created. */
export class MaterializedView<R> {
  declare readonly __row: R
  readonly query: RowSource<R>
  readonly withData: boolean

  constructor(query: RowSource<R>, withData: boolean) {
    this.query = query
    this.withData = withData
  }
}

/** A view written as SQL text, for definitions read from a database. Its rows are `R`, which the SQL cannot tell. */
export class RawView<R> {
  declare readonly __row: R
  readonly node: RawNode

  constructor(node: RawNode) {
    this.node = node
  }
}

type TriggerEvent = "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE"

type Predicate = ExpressionNode | BrandedExpression<boolean> | ExpressionLike<unknown>

type FunctionTarget<Keys extends string> =
  | Keys
  | { readonly name: string; readonly schema?: string }

type ColumnsOf<DB, T extends string> = T extends keyof DB ? keyof DB[T] & string : never

/**
 * `createTrigger` as the schema callback hands it out: the table must be a table of the schema, the
 * `UPDATE OF` columns must be columns of that table, and the function is named by the key it has in
 * `.functions()`. A function the schema does not manage is given as `{ name, schema? }`.
 */
export class TypedTrigger<DB, FnKeys extends string, T extends string = never> {
  readonly #builder: CreateTriggerBuilder
  readonly #fns: Readonly<Record<string, CreateFunctionNode>>

  constructor(builder: CreateTriggerBuilder, fns: Readonly<Record<string, CreateFunctionNode>>) {
    this.#builder = builder
    this.#fns = fns
  }

  #next<N extends string = T>(builder: CreateTriggerBuilder): TypedTrigger<DB, FnKeys, N> {
    return new TypedTrigger<DB, FnKeys, N>(builder, this.#fns)
  }

  orReplace(): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.orReplace())
  }

  on<N extends keyof DB & string>(table: N, schema?: string): TypedTrigger<DB, FnKeys, N> {
    return this.#next<N>(this.#builder.on(table, schema))
  }

  before(event: TriggerEvent, ...updateOf: ColumnsOf<DB, T>[]): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.before(event, ...updateOf))
  }

  after(event: TriggerEvent, ...updateOf: ColumnsOf<DB, T>[]): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.after(event, ...updateOf))
  }

  insteadOf(event: TriggerEvent, ...updateOf: ColumnsOf<DB, T>[]): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.insteadOf(event, ...updateOf))
  }

  withEvents(
    events: TriggerEvent[],
    options: { updateOf?: ColumnsOf<DB, T>[] } = {},
  ): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.withEvents(events, options))
  }

  forEachRow(): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.forEachRow())
  }

  forEachStatement(): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.forEachStatement())
  }

  when(predicate: Predicate): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.when(predicate as ExpressionNode))
  }

  executeFunction(
    fn: FunctionTarget<FnKeys>,
    ...args: (ExpressionNode | BrandedExpression<unknown> | string | number | boolean | null)[]
  ): TypedTrigger<DB, FnKeys, T> {
    let target: { name: string; schema?: string }
    if (typeof fn === "string") {
      const node = this.#fns[fn]
      if (!node) throw new InvalidSchemaError(`trigger: "${fn}" is not a function of this schema`)
      target = node.schema ? { name: node.name, schema: node.schema } : { name: node.name }
    } else {
      target = fn.schema ? { name: fn.name, schema: fn.schema } : { name: fn.name }
    }
    return this.#next(this.#builder.executeFunction(target, ...args))
  }

  deferrable(options: { initiallyDeferred?: boolean } = {}): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.deferrable(options))
  }

  build(): CreateTriggerNode {
    return this.#builder.build()
  }
}

/** `createPolicy` as the schema callback hands it out: the table must be a table of the schema. */
export class TypedPolicy<DB> {
  readonly #builder: CreatePolicyBuilder

  constructor(builder: CreatePolicyBuilder) {
    this.#builder = builder
  }

  on(table: keyof DB & string, schema?: string): TypedPolicy<DB> {
    return new TypedPolicy<DB>(this.#builder.on(table, schema))
  }

  permissive(): TypedPolicy<DB> {
    return new TypedPolicy<DB>(this.#builder.permissive())
  }

  restrictive(): TypedPolicy<DB> {
    return new TypedPolicy<DB>(this.#builder.restrictive())
  }

  for(command: NonNullable<CreatePolicyNode["forCommand"]>): TypedPolicy<DB> {
    return new TypedPolicy<DB>(this.#builder.for(command))
  }

  to(...roles: string[]): TypedPolicy<DB> {
    return new TypedPolicy<DB>(this.#builder.to(...roles))
  }

  using(predicate: Predicate): TypedPolicy<DB> {
    return new TypedPolicy<DB>(this.#builder.using(predicate as ExpressionNode))
  }

  withCheck(predicate: Predicate): TypedPolicy<DB> {
    return new TypedPolicy<DB>(this.#builder.withCheck(predicate as ExpressionNode))
  }

  build(): CreatePolicyNode {
    return this.#builder.build()
  }
}

export function typedTrigger<DB, FnKeys extends string>(
  name: string,
  fns: Readonly<Record<string, CreateFunctionNode>>,
): TypedTrigger<DB, FnKeys> {
  return new TypedTrigger<DB, FnKeys>(new CreateTriggerBuilder(name), fns)
}

export function typedPolicy<DB>(name: string): TypedPolicy<DB> {
  return new TypedPolicy<DB>(new CreatePolicyBuilder(name))
}
