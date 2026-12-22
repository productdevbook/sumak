import type { ASTNode, SelectNode } from "./ast/nodes.ts"
import { ASTWalker } from "./ast/walker.ts"
import type { CompiledQueryFn } from "./builder/compiled.ts"
import type { Dialect } from "./dialect/types.ts"
import { assertDriver, assertTimeouts } from "./driver/capabilities.ts"
import { closeDriver } from "./driver/close.ts"
import { gatedDriver } from "./driver/scope.ts"
import type { Driver, QueryTarget } from "./driver/types.ts"
import { InvalidArgumentError, InvalidConfigError, InvalidQueryError } from "./errors.ts"
import type { PluginManager } from "./plugin/plugin-manager.ts"
import type { SumakPlugin } from "./plugin/types.ts"
import { withBigintParams } from "./printer/integers.ts"
import { SchemaRoot } from "./query/schema-root.ts"
import { graphTable, values } from "./query/sources.ts"
import type { GraphTable } from "./query/sources.ts"
import { StatementCache } from "./query/statement-cache.ts"
import type { SchemaRelations } from "./query/with-relations.ts"
import { functionKeys } from "./schema/define-schema.ts"
import type { AnySchema } from "./schema/define-schema.ts"
import type { ReadableDb } from "./schema/schema-types.ts"
import { Sumak } from "./sumak.ts"
import type { Core } from "./sumak.ts"
import type { SQLDialect } from "./types.ts"

const refusal = (target: QueryTarget, what: string): InvalidQueryError =>
  new InvalidQueryError(`${target} only reads; ${what}`)

interface ReplicaConnection {
  readonly target: QueryTarget
  readonly driver: Driver
  /** `driver` with its reading methods only, under a name that says which replica it is. */
  readonly reader: Driver
  readonly dialect: Dialect<SQLDialect>
  /** Its own: the primary's driver may take integers in another form, and more parameters. */
  readonly statements: WeakMap<PluginManager, StatementCache>
}

/** The replicas and whose turn it is, shared by every instance derived from one `withReplicas()`. */
interface ReplicaSet {
  readonly connections: readonly ReplicaConnection[]
  turn: number
}

/** The texts that instances with the same plugins share on this replica. */
function statementsOf(
  { dialect, statements }: ReplicaConnection,
  manager: PluginManager,
): StatementCache {
  let own = statements.get(manager)
  if (own === undefined) {
    own = new StatementCache(() => dialect.createPrinter(), manager)
    statements.set(manager, own)
  }
  return own
}

function connectionOf(
  driver: Driver,
  index: number,
  given: Dialect<SQLDialect>,
): ReplicaConnection {
  const target: QueryTarget = `replica:${index}`
  const gated = gatedDriver(driver)
  const reader: Driver = {
    ...(driver.connection === undefined ? {} : { connection: driver.connection }),
    capabilities: driver.capabilities,
    name: `${driver.name ?? "driver"} (${target})`,
    ...(driver.errorInfo ? { errorInfo: driver.errorInfo.bind(driver) } : {}),
    query: (sql, params, options) => gated.query(sql, params, options),
    execute: () => Promise.reject(refusal(target, "run a statement without rows on db")),
    ...(gated.stream
      ? { stream: (sql, params, options) => gated.stream!(sql, params, options) }
      : {}),
  }
  const dialect = driver.capabilities.integers === "safe" ? withBigintParams(given) : given
  return { target, driver, reader, dialect, statements: new WeakMap() }
}

class LockFinder extends ASTWalker {
  readonly #target: QueryTarget

  constructor(target: QueryTarget) {
    super()
    this.#target = target
  }

  override visitSelect(node: SelectNode): SelectNode {
    if (node.lock !== undefined) {
      throw refusal(this.#target, "a row lock belongs in a transaction on db")
    }
    return super.visitSelect(node)
  }
}

const reads = new WeakSet<ASTNode>()

function assertReads(node: ASTNode, target: QueryTarget): ASTNode {
  if (reads.has(node)) return node
  const statement = node.type === "explain" ? node.statement : node
  if (statement.type !== "select") {
    throw refusal(target, `run this ${statement.type.toUpperCase()} on db`)
  }
  new LockFinder(target).visitSelect(statement)
  reads.add(node)
  return node
}

/** The instance behind a replica: the primary's plugins, hooks and listeners on another driver. */
class ReplicaExecutor<S extends AnySchema, D extends SQLDialect> extends Sumak<S, D> {
  readonly #reader: Driver

  constructor(core: Core, connection: ReplicaConnection) {
    const { target, driver, reader, dialect } = connection
    const { maxParameters = Infinity } = driver.capabilities
    super(
      {
        ...core,
        target,
        assertAllowed: (node) => void assertReads(node, target),
        dialect,
        statements: statementsOf(connection, core.manager),
        maxParameters: Math.min(core.maxParameters, maxParameters),
      },
      driver,
    )
    this.#reader = reader
  }

  override driver(): Driver {
    super.driver()
    return this.#reader
  }

  override driverOrNull(): Driver {
    return this.driver()
  }
}

/**
 * One read replica: the reading half of the typed database. It has no method that writes, opens a
 * transaction or takes raw SQL, and at run time those names throw `InvalidQueryError`, as a SELECT
 * with a row lock does. Plugins, hooks and listeners are those of the instance it came from.
 *
 * ```ts
 * import type { ReadReplica } from "sumak"
 *
 * const activeUsers = (from: ReadReplica<typeof schema, "pg">) =>
 *   from.selectFrom("users").select("id").where(({ users }) => users.active.eq(true)).many()
 * ```
 */
export class ReadReplica<S extends AnySchema, D extends SQLDialect = SQLDialect> extends SchemaRoot<
  ReadableDb<S>,
  S["__fns"],
  D,
  ReadableDb<S> & SchemaRelations<S["__relations"]>
> {
  /** Which replica this is, as the `target` of its events names it. */
  readonly target: QueryTarget
  readonly #executor: Sumak<S, D>

  /** @internal Read `db.replica` of an instance from `withReplicas()`. */
  constructor(core: Core, connection: ReplicaConnection) {
    const { target } = connection
    const executor = new ReplicaExecutor<S, D>(core, connection)
    const { ctx } = executor.internals()
    super(
      {
        ...ctx,
        compile: (node, binding, options) =>
          ctx.compile(assertReads(node, target), binding, options),
        compileDraft: (draft) => {
          assertReads(draft.raw, target)
          return ctx.compileDraft!(draft)
        },
      },
      functionKeys(core.schema),
    )
    this.target = target
    this.#executor = executor
  }

  /** `(VALUES ...) AS alias(col, ...)` as a source for `selectFrom()` and the joins. */
  values: typeof values = values

  /** `FROM GRAPH_TABLE(...)` (SQL:2023) or `cypher(...)` (Apache AGE) as a source. */
  graphTable(graph: string): GraphTable<Readonly<Record<string, unknown>>> {
    return graphTable(graph)
  }

  /** Bind a compiled SELECT to this replica; any other statement throws. */
  prepared<P extends Record<string, unknown>, R>(
    query: CompiledQueryFn<P, R>,
  ): CompiledQueryFn<P, R> {
    assertReads(query.node, this.target)
    return this.#executor.prepared(query)
  }
}

for (const name of [
  "batch",
  "close",
  "connection",
  "copyInto",
  "deleteFrom",
  "executeCompiled",
  "executeCompiledNoRows",
  "insertInto",
  "insertMany",
  "listen",
  "mergeInto",
  "raw",
  "restore",
  "softDelete",
  "startTransaction",
  "transaction",
  "update",
]) {
  Object.defineProperty(ReadReplica.prototype, name, {
    configurable: true,
    value(this: ReadReplica<AnySchema>): never {
      throw refusal(this.target, `call ${name}() on db`)
    },
  })
}

/**
 * What `withReplicas()` returns: the database on the primary, plus `replica`.
 *
 * ```ts
 * import type { ReplicatedSumak } from "sumak"
 *
 * async function rename(db: ReplicatedSumak<typeof schema, "pg">, id: number, name: string) {
 *   const before = await db.replica.selectFrom("users").select("name").one()
 *   await db.update("users").set({ name }).where(({ users }) => users.id.eq(id)).exec()
 *   return before.name
 * }
 * ```
 */
export class ReplicatedSumak<S extends AnySchema, D extends SQLDialect = SQLDialect> extends Sumak<
  S,
  D
> {
  readonly #core: Core
  readonly #set: ReplicaSet
  readonly #replicas: (ReadReplica<S, D> | undefined)[] = []

  /** @internal Use `withReplicas()`. */
  constructor(core: Core, driver: Driver, set: ReplicaSet) {
    super({ ...core, target: "primary" }, driver)
    this.#core = core
    this.#set = set
  }

  /**
   * The next replica in turn, to read from. Every read of the property takes the next one, so keep
   * it in a constant for queries that belong together. A replica may be behind: read what you have
   * just written from `db`.
   */
  get replica(): ReadReplica<S, D> {
    const set = this.#set
    const i = set.turn
    set.turn = (i + 1) % set.connections.length
    return (this.#replicas[i] ??= new ReadReplica<S, D>(this.#core, set.connections[i]!))
  }

  #again(db: Sumak<S, D>): ReplicatedSumak<S, D> {
    const { core, driver } = db.internals()
    return new ReplicatedSumak<S, D>(core, driver!, this.#set)
  }

  override use(...plugins: SumakPlugin[]): ReplicatedSumak<S, D> {
    return this.#again(super.use(...plugins))
  }

  override withSchema(schema: string): ReplicatedSumak<S, D> {
    return this.#again(super.withSchema(schema))
  }

  override withContext(context: unknown): ReplicatedSumak<S, D> {
    return this.#again(super.withContext(context))
  }

  /**
   * Closes the primary and every replica, each once. When one of them fails to close, the others
   * are closed all the same and the first error comes back, the primary's before a replica's.
   */
  override async close(): Promise<void> {
    const closing = [
      super.close(),
      ...this.#set.connections.map(({ driver }) => closeDriver(driver)),
    ]
    const failed = (await Promise.allSettled(closing)).find(({ status }) => status === "rejected")
    if (failed) throw (failed as PromiseRejectedResult).reason
  }
}

/**
 * Adds read replicas to `db`. The result works as `db` does, on the primary, and has `replica`
 * to read from the replicas in turn. Nothing is sent to a replica by itself: transactions,
 * `connection()` and every query on the instance stay on the primary.
 *
 * Where there is no replica, such as on a developer's machine, pass the primary's own driver.
 *
 * ```ts
 * import { sumak, withReplicas } from "sumak"
 * import { pgDialect } from "sumak/pg"
 * import { pgDriver } from "sumak/drivers/pg"
 * import { Pool } from "pg"
 *
 * const pool = (host: string) => pgDriver(new Pool({ connectionString: `postgres://${host}/app` }))
 *
 * const db = withReplicas(sumak({ dialect: pgDialect(), schema, driver: pool("primary") }), [
 *   pool("replica-1"),
 *   pool("replica-2"),
 * ])
 *
 * await db.insertInto("users").values({ name: "Ada", email: "ada@example.com" }).exec()
 * await db.replica.selectFrom("users").select("id").many()
 * await db.close()
 * ```
 */
export function withReplicas<S extends AnySchema, D extends SQLDialect>(
  db: Sumak<S, D>,
  replicas: readonly Driver[],
): ReplicatedSumak<S, D> {
  const { core, driver, scoped } = db.internals()
  if (scoped) {
    throw new InvalidArgumentError(
      "withReplicas() takes the instance of sumak(), not the one of a transaction or a connection.",
    )
  }
  if (db instanceof ReplicatedSumak) {
    throw new InvalidArgumentError("this instance has replicas; pass all of them in one call.")
  }
  if (driver === undefined) {
    throw new InvalidConfigError(
      "withReplicas() needs a driver for the primary: sumak({ dialect, driver, schema }).",
      "driver",
    )
  }
  if (replicas.length === 0) {
    throw new InvalidConfigError(
      "withReplicas() needs at least one replica; where there is none, pass the driver of the primary.",
      "replicas",
    )
  }
  const connections = replicas.map((replica, i) => {
    assertDriver(replica, core.dialect.name, `replicas[${i}]`)
    const connection = connectionOf(replica, i, core.given)
    if (core.timeoutMs > 0) assertTimeouts(connection.reader)
    return connection
  })
  return new ReplicatedSumak<S, D>(core, driver, { connections, turn: 0 })
}
