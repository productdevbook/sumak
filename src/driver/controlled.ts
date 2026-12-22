import {
  InvalidArgumentError,
  TransactionClosedError,
  TransactionRolledBackError,
} from "../errors.ts"
import type { SQLDialect } from "../types.ts"
import { quote, echo } from "../utils/quote.ts"
import { ScopeCallbacks } from "./callbacks.ts"
import { assertSavepoints } from "./capabilities.ts"
import { assertOpen } from "./close.ts"
import type { RunContext } from "./execute.ts"
import type { Scope } from "./scope.ts"
import { runTransaction, runUndone, sendTcl } from "./transaction.ts"
import type { Driver, RunOptions, TransactionOptions } from "./types.ts"

const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function assertSavepointName(name: string): void {
  if (typeof name !== "string" || !SAVEPOINT_NAME.test(name)) {
    throw new InvalidArgumentError(
      `a savepoint name must match ${SAVEPOINT_NAME.source}, got ${echo(name)}.`,
    )
  }
  if (/^sumak_sp_/i.test(name)) {
    throw new InvalidArgumentError(
      `${quote(name)} is a name db.transaction() gives its own savepoints; use another prefix than sumak_sp_.`,
    )
  }
}

/** Ends a transaction whose callback waits for `commit()` or `rollback()`. */
export class TransactionControl {
  readonly #scope: Scope
  readonly #done: Promise<void>
  readonly #gate: PromiseWithResolvers<void>
  readonly #dialect: SQLDialect
  #savepoints: {
    readonly name: string
    readonly place: number
    readonly failed: Scope["failed"]
  }[] = []
  #decided = false

  constructor(args: {
    scope: Scope
    done: Promise<void>
    gate: PromiseWithResolvers<void>
    dialect: SQLDialect
  }) {
    this.#scope = args.scope
    this.#done = args.done
    this.#gate = args.gate
    this.#dialect = args.dialect
  }

  #decide(): void {
    if (this.#decided) throw new TransactionClosedError()
    if (this.#scope.isAborted()) throw this.#scope.abortError()
    this.#decided = true
  }

  async commit(): Promise<void> {
    this.#decide()
    try {
      assertOpen(this.#scope.root)
      this.#gate.resolve()
    } catch (error) {
      // Still ends the transaction: closing a pool waits for the connection to come back.
      this.#gate.reject(error)
    }
    await this.#done
  }

  async rollback(): Promise<void> {
    this.#decide()
    const asked: Error & { rollbackError?: unknown } = new TransactionRolledBackError(
      "the transaction was rolled back by rollback()",
    )
    this.#gate.reject(asked)
    try {
      await this.#done
    } catch (error) {
      if (error === asked) {
        if (asked.rollbackError !== undefined) throw asked.rollbackError
      } else if (error !== this.#scope.ended?.error) throw error
    }
  }

  async savepoint(name: string, context: RunContext): Promise<void> {
    assertSavepointName(name)
    this.#scope.check()
    assertSavepoints(this.#scope.root)
    await this.#scope.hold(async () => {
      await sendTcl(this.#scope, this.#dialect, context, { type: "tcl_savepoint", name })
      this.#savepoints.push({
        name,
        place: ScopeCallbacks.place(),
        failed: this.#scope.failed,
      })
    })
  }

  async rollbackTo(name: string, context: RunContext): Promise<void> {
    assertSavepointName(name)
    const undone = await this.#scope.hold(async () => {
      await sendTcl(this.#scope, this.#dialect, context, {
        type: "tcl_rollback",
        toSavepoint: name,
      })
      const at = this.#find(name)
      if (at < 0) return []
      const { place, failed } = this.#savepoints[at]!
      this.#scope.failed = failed
      this.#savepoints = this.#savepoints.slice(0, at + 1)
      return this.#scope.callbacks.rolledBack(place)
    })
    await runUndone(this.#scope, context, undone)
  }

  async release(name: string, context: RunContext): Promise<void> {
    assertSavepointName(name)
    await this.#scope.hold(async () => {
      // SQL Server has no RELEASE: the savepoint ends with the transaction.
      if (this.#dialect === "mssql") return
      await sendTcl(this.#scope, this.#dialect, context, { type: "tcl_release_savepoint", name })
      const at = this.#find(name)
      if (at >= 0) this.#savepoints = this.#savepoints.slice(0, at)
    })
  }

  /** What leaving an `await using` block does; the error of the block must not be hidden. */
  async dispose(): Promise<void> {
    if (this.#scope.isAborted()) return
    await (this.#decided ? this.#done : this.rollback()).catch(() => {})
  }

  #find(name: string): number {
    const folds = this.#dialect === "mysql" || this.#dialect === "sqlite"
    const key = (text: string): string => (folds ? text.toLowerCase() : text)
    return this.#savepoints.findLastIndex((savepoint) => key(savepoint.name) === key(name))
  }
}

/**
 * A transaction as an object instead of a callback: `runTransaction()` with a callback that waits
 * until the caller decides, so every rule of a callback transaction holds.
 */
export async function startControlled(args: {
  driver: Driver
  pin: Scope | undefined
  dialect: SQLDialect
  options: TransactionOptions & RunOptions
  context: RunContext
}): Promise<{ scope: Scope; control: TransactionControl }> {
  if ((args.options as { readonly retry?: unknown }).retry !== undefined) {
    throw new InvalidArgumentError(
      "startTransaction() takes no retry: it cannot run your code again; use db.transaction().",
    )
  }
  const begun = Promise.withResolvers<Scope>()
  const gate = Promise.withResolvers<void>()
  const done = runTransaction<void>({
    ...args,
    fn: (scope) => {
      begun.resolve(scope)
      return gate.promise
    },
  })
  done.catch(begun.reject)
  const scope = await begun.promise
  return { scope, control: new TransactionControl({ scope, done, gate, dialect: args.dialect }) }
}
