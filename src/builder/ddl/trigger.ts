import type { CreateTriggerNode, DropTriggerNode } from "../../ast/ddl-nodes.ts"
import type { ExpressionNode } from "../../ast/nodes.ts"
import type { Expression } from "../../ast/typed-expression.ts"
import { InvalidDdlError } from "../../errors.ts"
import type { ExpressionLike } from "../../query/expression.ts"

type TriggerEvent = "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE"

type TriggerStatement = ExpressionNode | Expression<unknown> | ExpressionLike<unknown>

/** What a trigger runs on one database: a `sql` template, or one for each statement. */
export type TriggerSql = TriggerStatement | readonly TriggerStatement[]

/**
 * What a trigger runs, for each database it is used on. The text goes between `BEGIN` and `END` as it
 * is; sumak does not translate it. MariaDB runs the text of `mysql` when it has none of its own.
 *
 * ```ts
 * import { sql } from "sumak"
 * import type { TriggerBody } from "sumak/ddl"
 *
 * const body: TriggerBody = {
 *   mysql: sql`INSERT INTO log (user_id) VALUES (NEW.id)`,
 *   sqlite: sql`INSERT INTO log (user_id) VALUES (NEW.id)`,
 *   mssql: sql`INSERT INTO log (user_id) SELECT id FROM inserted`,
 * }
 * ```
 *
 * @experimental
 */
export interface TriggerBody {
  readonly mysql?: TriggerSql
  readonly mariadb?: TriggerSql
  readonly sqlite?: TriggerSql
  readonly mssql?: TriggerSql
}

/**
 * Builder for {@link CreateTriggerNode}, `CREATE TRIGGER`. On PostgreSQL a trigger runs a function,
 * `.executeFunction(name)`; on MySQL, MariaDB, SQLite and SQL Server it runs the statements of
 * `.body({ … })`. A trigger can have both, and each database takes its own.
 *
 * ```ts
 * import { ddl } from "sumak/ddl"
 * import { sql } from "sumak"
 *
 * ddl(db)
 *   .createTrigger("audit_users_updated")
 *   .on("users")
 *   .after("UPDATE", "email", "phone")
 *   .forEachRow()
 *   .when(sql`NEW."email" IS DISTINCT FROM OLD."email"`)
 *   .executeFunction("log_user_change")
 *   .build()
 *
 * // on SQLite
 * ddl(db)
 *   .createTrigger("users_touch")
 *   .on("users")
 *   .after("UPDATE")
 *   .body({ sqlite: sql`UPDATE users SET touched = 1 WHERE id = NEW.id` })
 *   .build()
 * ```
 *
 * What a database lacks throws `UnsupportedDialectFeatureError` when the trigger is printed:
 *
 * - several events in one trigger, on SQLite, MySQL and MariaDB before 12.0;
 * - `UPDATE OF` columns, on SQL Server, MySQL and MariaDB before 12.0;
 * - `.when()`, on SQL Server, MySQL and MariaDB: write the condition into the body;
 * - `BEFORE`, on SQL Server; `INSTEAD OF`, on MySQL and MariaDB;
 * - `.forEachStatement()`, on SQLite, MySQL and MariaDB. A trigger of SQL Server always runs once for
 *   a statement and reads the rows in `inserted` and `deleted`;
 * - `.orReplace()`, on SQLite and MySQL; `TRUNCATE` and `.deferrable()`, everywhere but PostgreSQL.
 *
 * @experimental
 */
export class CreateTriggerBuilder {
  private readonly node: CreateTriggerNode

  constructor(name: string)
  constructor(node: CreateTriggerNode)
  constructor(arg1: string | CreateTriggerNode) {
    if (typeof arg1 === "string") {
      this.node = {
        type: "create_trigger",
        name: arg1,
        table: "",
        timing: "AFTER",
        events: [],
        forEach: "ROW",
        functionName: "",
      }
    } else {
      this.node = arg1
    }
  }

  private clone(patch: Partial<CreateTriggerNode>): CreateTriggerBuilder {
    return new CreateTriggerBuilder({ ...this.node, ...patch })
  }

  /** `CREATE OR REPLACE TRIGGER` on PostgreSQL and MariaDB, `CREATE OR ALTER TRIGGER` on SQL Server. */
  orReplace(): CreateTriggerBuilder {
    return this.clone({ orReplace: true })
  }

  on(table: string, schema?: string): CreateTriggerBuilder {
    return this.clone(schema === undefined ? { table } : { table, schema })
  }

  /** `BEFORE <event>[, <event>...]` — multi-event triggers fire on any
   * of the listed events. The `UPDATE` event accepts optional column
   * names — pass them as `.before("UPDATE", "col1", "col2")` to emit
   * `BEFORE UPDATE OF "col1", "col2"`. */
  before(event: TriggerEvent, ...updateOfCols: string[]): CreateTriggerBuilder {
    return this.events("BEFORE", [event], updateOfCols)
  }

  after(event: TriggerEvent, ...updateOfCols: string[]): CreateTriggerBuilder {
    return this.events("AFTER", [event], updateOfCols)
  }

  insteadOf(event: TriggerEvent, ...updateOfCols: string[]): CreateTriggerBuilder {
    return this.events("INSTEAD OF", [event], updateOfCols)
  }

  /**
   * Lower-level events setter — useful when you want multiple events
   * in one call (`AFTER INSERT OR UPDATE OR DELETE`). The timing must
   * already be set via `.before(...)` / `.after(...)` / `.insteadOf(...)`
   * — calling `.events(...)` after one of those *replaces* the prior
   * event list with the new one while preserving the timing.
   *
   * Pass `updateOf` to restrict an `UPDATE` event to specific columns
   * — only valid when the event list contains `UPDATE`.
   */
  withEvents(events: TriggerEvent[], opts: { updateOf?: string[] } = {}): CreateTriggerBuilder {
    if (events.length === 0) {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${this.node.name}": .withEvents([]) requires at least one event.`,
      )
    }
    return this.clone({
      events: [...events],
      updateOf: opts.updateOf ? [...opts.updateOf] : undefined,
    })
  }

  private events(
    timing: CreateTriggerNode["timing"],
    events: TriggerEvent[],
    updateOfCols: string[],
  ): CreateTriggerBuilder {
    const updateOf = updateOfCols.length > 0 ? [...updateOfCols] : undefined
    if (updateOf && !events.includes("UPDATE")) {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${this.node.name}": UPDATE OF column list is only valid with the UPDATE event.`,
      )
    }
    return this.clone({ timing, events: [...events], updateOf })
  }

  forEachRow(): CreateTriggerBuilder {
    return this.clone({ forEach: "ROW" })
  }

  forEachStatement(): CreateTriggerBuilder {
    return this.clone({ forEach: "STATEMENT" })
  }

  when(expr: ExpressionNode | Expression<boolean>): CreateTriggerBuilder {
    const node = unwrapPredicate(expr)
    return this.clone({ when: node })
  }

  /**
   * `EXECUTE FUNCTION "name"(args)` — the function to fire. Most
   * triggers take no args; pass them positionally if needed (literals,
   * `val(...)`, etc.). Schema-qualified function names should be
   * passed as a two-arg form: `.executeFunction({ schema, name }, ...)`.
   */
  executeFunction(
    name: string | { name: string; schema?: string },
    ...args: (ExpressionNode | Expression<unknown> | string | number | boolean | null)[]
  ): CreateTriggerBuilder {
    const fnName = typeof name === "string" ? name : name.name
    const fnSchema = typeof name === "string" ? undefined : name.schema
    const argNodes = args.length > 0 ? args.map((a) => coerceArg(a)) : undefined
    return this.clone({
      functionName: fnName,
      functionSchema: fnSchema,
      functionArgs: argNodes,
    })
  }

  /**
   * What the trigger runs on MySQL, MariaDB, SQLite and SQL Server, by database. Give a `sql`
   * template, with the `;` between its statements, or an array of templates; sumak writes the
   * `BEGIN … END` around them. A bound value throws: a trigger has no parameters.
   *
   * ```ts
   * import { sql } from "sumak"
   * import { createTrigger } from "sumak/ddl"
   *
   * createTrigger("posts_deleted")
   *   .on("posts")
   *   .after("DELETE")
   *   .body({
   *     mysql: [
   *       sql`DELETE FROM post_tags WHERE post_id = OLD.id`,
   *       sql`UPDATE users SET posts = posts - 1 WHERE id = OLD.user_id`,
   *     ],
   *     mssql: sql`DELETE FROM post_tags WHERE post_id IN (SELECT id FROM deleted)`,
   *   })
   *   .build()
   * ```
   */
  body(body: TriggerBody): CreateTriggerBuilder {
    const nodes = Object.entries(body).flatMap(([name, given]) => {
      if (given === undefined) return []
      const statements = (Array.isArray(given) ? given : [given]) as TriggerStatement[]
      return [[name, statements.map((s) => coerceArg(s as ExpressionNode))] as const]
    })
    return this.clone({ body: Object.fromEntries(nodes) })
  }

  /**
   * `CREATE CONSTRAINT TRIGGER ... DEFERRABLE [INITIALLY DEFERRED]`.
   * Constraint triggers fire at commit time rather than statement
   * time; they must use `AFTER` timing and `FOR EACH ROW`.
   */
  deferrable(opts: { initiallyDeferred?: boolean } = {}): CreateTriggerBuilder {
    return this.clone({
      constraint: { deferrable: true, initiallyDeferred: opts.initiallyDeferred === true },
    })
  }

  build(): CreateTriggerNode {
    return {
      ...this.node,
      events: [...this.node.events],
      updateOf: this.node.updateOf ? [...this.node.updateOf] : undefined,
      functionArgs: this.node.functionArgs ? [...this.node.functionArgs] : undefined,
      constraint: this.node.constraint ? { ...this.node.constraint } : undefined,
      body: this.node.body ? { ...this.node.body } : undefined,
    }
  }
}

function unwrapPredicate(expr: ExpressionNode | Expression<boolean>): ExpressionNode {
  if (
    typeof expr === "object" &&
    expr !== null &&
    "node" in (expr as { node?: unknown }) &&
    typeof (expr as { node?: unknown }).node === "object" &&
    (expr as { node: unknown }).node !== null
  ) {
    return (expr as Expression<boolean>).node
  }
  return expr as ExpressionNode
}

function coerceArg(
  v: ExpressionNode | Expression<unknown> | string | number | boolean | null,
): ExpressionNode {
  if (
    typeof v === "object" &&
    v !== null &&
    "node" in (v as { node?: unknown }) &&
    typeof (v as { node?: unknown }).node === "object" &&
    (v as { node: unknown }).node !== null
  ) {
    return (v as Expression<unknown>).node
  }
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
    return { type: "literal", value: v }
  }
  return v as ExpressionNode
}

/** Factory for {@link CreateTriggerBuilder}. */
export function createTrigger(name: string): CreateTriggerBuilder {
  return new CreateTriggerBuilder(name)
}

/**
 * Builder for {@link DropTriggerNode}: `DROP TRIGGER [IF EXISTS] <name>`, on PostgreSQL with
 * `ON <table> [CASCADE]`.
 *
 * @experimental
 */
export class DropTriggerBuilder {
  private readonly node: DropTriggerNode

  constructor(name: string)
  constructor(node: DropTriggerNode)
  constructor(arg1: string | DropTriggerNode) {
    if (typeof arg1 === "string") {
      this.node = { type: "drop_trigger", name: arg1, table: "" }
    } else {
      this.node = arg1
    }
  }

  private clone(patch: Partial<DropTriggerNode>): DropTriggerBuilder {
    return new DropTriggerBuilder({ ...this.node, ...patch })
  }

  on(table: string, schema?: string): DropTriggerBuilder {
    return this.clone(schema === undefined ? { table } : { table, schema })
  }

  ifExists(): DropTriggerBuilder {
    return this.clone({ ifExists: true })
  }

  cascade(): DropTriggerBuilder {
    return this.clone({ cascade: true })
  }

  build(): DropTriggerNode {
    return { ...this.node }
  }
}

/** Factory for {@link DropTriggerBuilder}. */
export function dropTrigger(name: string): DropTriggerBuilder {
  return new DropTriggerBuilder(name)
}
