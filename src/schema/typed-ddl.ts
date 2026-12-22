import type { CreateFunctionNode, CreatePolicyNode, CreateTriggerNode } from "../ast/ddl-nodes.ts"
import type { ExpressionNode, RawNode } from "../ast/nodes.ts"
import type { Expression as BrandedExpression } from "../ast/typed-expression.ts"
import { CreatePolicyBuilder } from "../builder/ddl/policy.ts"
import { CreateTriggerBuilder } from "../builder/ddl/trigger.ts"
import type { TriggerBody } from "../builder/ddl/trigger.ts"
import { InvalidSchemaError } from "../errors.ts"
import type { ExpressionLike, RowSource } from "../query/expression.ts"
import { splitTableKey } from "./table-key.ts"
import type { IndexColumnDef, IndexDef } from "./table.ts"

type ViewColumn<R> = keyof R & string

/** An index of a materialized view with the rows `R`: an {@link IndexDef} on the columns of the view. */
export type ViewIndex<R> = Omit<IndexDef, "columns" | "include"> & {
  readonly columns: readonly (
    | ViewColumn<R>
    | (Omit<IndexColumnDef, "column"> & { readonly column?: ViewColumn<R> })
  )[]
  readonly include?: readonly ViewColumn<R>[]
}

export interface MaterializedOptions<R> {
  /** `false` creates the view empty: `WITH NO DATA`. */
  readonly withData?: boolean
  readonly indexes?: readonly ViewIndex<R>[]
}

/** A materialized view: the query, whether it is filled when it is created, and its indexes. */
export class MaterializedView<R> {
  declare readonly __row: R
  readonly query: RowSource<R> | RawView<R>
  readonly withData: boolean
  readonly indexes: readonly IndexDef[] | undefined

  constructor(query: RowSource<R> | RawView<R>, options: MaterializedOptions<R> = {}) {
    this.query = query
    this.withData = options.withData !== false
    this.indexes = options.indexes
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
 * `.functions()`. A function the schema does not manage is given as `{ name, schema? }`. MySQL,
 * MariaDB, SQLite and SQL Server take `.body({ … })` in its place.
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
    const key = splitTableKey(table)
    return this.#next<N>(this.#builder.on(key.name, schema ?? key.schema))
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

  /**
   * The statements the trigger runs on MySQL, MariaDB, SQLite and SQL Server, by database.
   *
   * ```ts
   * import { defineSchema, integer, serial, sql } from "sumak"
   *
   * defineSchema({
   *   tables: {
   *     posts: { id: serial().primaryKey(), userId: integer().notNull() },
   *     counts: { userId: integer().primaryKey(), posts: integer().notNull() },
   *   },
   * }).triggers(({ createTrigger }) => [
   *   createTrigger("posts_count")
   *     .on("posts")
   *     .after("INSERT")
   *     .body({ sqlite: sql`UPDATE counts SET posts = posts + 1 WHERE userId = NEW.userId` })
   *     .build(),
   * ])
   * ```
   */
  body(body: TriggerBody): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.body(body))
  }

  deferrable(options: { initiallyDeferred?: boolean } = {}): TypedTrigger<DB, FnKeys, T> {
    return this.#next(this.#builder.deferrable(options))
  }

  build(): CreateTriggerNode {
    return this.#builder.build()
  }
}

/** A role a policy may name: the schema's roles when it lists any, and the three keywords of CREATE POLICY. */
export type PolicyRole<R> = [R] extends [undefined]
  ? string
  : 0 extends 1 & R
    ? string
    : (keyof R & string) | PolicyKeyword

export type PolicyKeyword =
  | "public"
  | "current_user"
  | "session_user"
  | "PUBLIC"
  | "CURRENT_USER"
  | "SESSION_USER"

/** `createPolicy` as the schema callback hands it out: the table must be a table of the schema. */
export class TypedPolicy<DB, R = undefined> {
  readonly #builder: CreatePolicyBuilder

  constructor(builder: CreatePolicyBuilder) {
    this.#builder = builder
  }

  on(table: keyof DB & string, schema?: string): TypedPolicy<DB, R> {
    const key = splitTableKey(table)
    return new TypedPolicy<DB, R>(this.#builder.on(key.name, schema ?? key.schema))
  }

  permissive(): TypedPolicy<DB, R> {
    return new TypedPolicy<DB, R>(this.#builder.permissive())
  }

  restrictive(): TypedPolicy<DB, R> {
    return new TypedPolicy<DB, R>(this.#builder.restrictive())
  }

  for(command: NonNullable<CreatePolicyNode["forCommand"]>): TypedPolicy<DB, R> {
    return new TypedPolicy<DB, R>(this.#builder.for(command))
  }

  to(...roles: PolicyRole<R>[]): TypedPolicy<DB, R> {
    return new TypedPolicy<DB, R>(this.#builder.to(...roles))
  }

  using(predicate: Predicate): TypedPolicy<DB, R> {
    return new TypedPolicy<DB, R>(this.#builder.using(predicate as ExpressionNode))
  }

  withCheck(predicate: Predicate): TypedPolicy<DB, R> {
    return new TypedPolicy<DB, R>(this.#builder.withCheck(predicate as ExpressionNode))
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

export function typedPolicy<DB, R = undefined>(name: string): TypedPolicy<DB, R> {
  return new TypedPolicy<DB, R>(new CreatePolicyBuilder(name))
}
