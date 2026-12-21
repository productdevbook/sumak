import { abortError } from "../driver/types.ts"
import type { PgQueryable, PgStatement } from "./pg.ts"

type Result = Awaited<ReturnType<PgQueryable["query"]>>

interface Session {
  /** The text of each name the server keeps, the least recently used first. */
  readonly names: Map<string, string>
  /** Names to deallocate once the connection is outside a transaction. */
  readonly stale: Set<string>
  inTransaction: boolean
}

const BEGIN = /^\s*(?:BEGIN|START\s+TRANSACTION)\b/i
const END = /^\s*(?:COMMIT|END|ABORT|ROLLBACK(?!(?:\s+(?:WORK|TRANSACTION))?\s+TO\b))\b/i

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code

/** Whether a kept statement failed because the table it reads has changed since it was parsed. */
function isStalePlan(error: unknown): boolean {
  const { routine } = error as { routine?: unknown }
  return codeOf(error) === "0A000" && (routine === undefined || routine === "RevalidateCachedQuery")
}

/** What node-postgres remembers of the names it has parsed; a name it lacks is parsed anew. */
function parsedBy(client: PgQueryable): Record<string, string | undefined> | undefined {
  const { connection } = client as { connection?: { parsedStatements?: Record<string, string> } }
  return connection?.parsedStatements
}

function assertLive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal)
}

/**
 * The statements each connection keeps under a name, at most `max` of them: the least recently used
 * one is deallocated for a new one.
 */
export class NamedStatements {
  readonly #max: number
  readonly #sessions = new WeakMap<PgQueryable, Session>()

  constructor(max: number) {
    this.#max = max
  }

  /** Follows `sql`, which is sent on `client`, in and out of a transaction. */
  note(client: PgQueryable, sql: string): void {
    if (BEGIN.test(sql)) this.#session(client).inTransaction = true
    else if (END.test(sql)) this.#session(client).inTransaction = false
  }

  /** Whether `client` has names to deallocate now. */
  pending(client: PgQueryable): boolean {
    const session = this.#sessions.get(client)
    return session !== undefined && session.stale.size > 0 && !this.#inTransaction(client, session)
  }

  async flush(client: PgQueryable): Promise<void> {
    const session = this.#session(client)
    for (const name of session.stale) await this.#drop(client, session, name)
  }

  /**
   * Sends `statement` under its name, or without one while the name stands for another text. A plan
   * that no longer fits its table is dropped and the statement sent again, once; in a transaction,
   * which the failure has ended, the error stands and the name goes afterwards.
   */
  async send(
    client: PgQueryable,
    statement: PgStatement,
    signal: AbortSignal | undefined,
  ): Promise<Result> {
    const session = this.#session(client)
    const inTransaction = this.#inTransaction(client, session)
    if (!inTransaction && session.stale.size > 0) await this.flush(client)
    const { name, ...unnamed } = statement
    const known = name === undefined ? undefined : session.names.get(name)
    if (
      name === undefined ||
      session.stale.has(name) ||
      (known !== undefined && known !== statement.text)
    ) {
      assertLive(signal)
      return client.query(unnamed)
    }
    if (known === undefined) {
      for (const oldest of session.names.keys()) {
        if (session.names.size < this.#max) break
        session.names.delete(oldest)
        await this.#drop(client, session, oldest)
      }
    } else session.names.delete(name)
    session.names.set(name, statement.text)
    try {
      assertLive(signal)
      return await client.query(statement)
    } catch (error) {
      const parsed = parsedBy(client)
      if (known === undefined || !isStalePlan(error)) {
        if (parsed !== undefined && parsed[name] === undefined) session.names.delete(name)
        throw error
      }
      session.names.delete(name)
      if (inTransaction) {
        session.stale.add(name)
        throw error
      }
      await this.#drop(client, session, name)
      assertLive(signal)
      if (session.stale.has(name)) return client.query(unnamed)
      session.names.set(name, statement.text)
      return client.query(statement)
    }
  }

  async #drop(client: PgQueryable, session: Session, name: string): Promise<void> {
    const parsed = parsedBy(client)
    if (parsed === undefined || parsed[name] !== undefined) {
      try {
        await client.query(`DEALLOCATE "${name}"`)
      } catch (error) {
        // 26000: the server has no such statement, so it is gone already.
        if (codeOf(error) !== "26000") {
          session.stale.add(name)
          return
        }
      }
    }
    session.stale.delete(name)
    if (parsed !== undefined) delete parsed[name]
  }

  #session(client: PgQueryable): Session {
    let session = this.#sessions.get(client)
    if (session === undefined) {
      session = { names: new Map(), stale: new Set(), inTransaction: false }
      this.#sessions.set(client, session)
    }
    return session
  }

  #inTransaction(client: PgQueryable, session: Session): boolean {
    const { getTransactionStatus } = client as { getTransactionStatus?(): string | null }
    if (typeof getTransactionStatus !== "function") return session.inTransaction
    const status = getTransactionStatus.call(client)
    return status === "T" || status === "E"
  }
}
