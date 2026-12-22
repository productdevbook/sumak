import { InvalidArgumentError } from "../errors.ts"
import { allocQueryEventId } from "./execute.ts"
import type { RunContext } from "./execute.ts"
import { now } from "./limit.ts"

export type Callback = () => unknown

interface Registered {
  /** Its place among all registrations, so that lists of nested scopes merge in order. */
  readonly at: number
  readonly run: Callback
}

let registrations = 0

const byPlace = (a: Registered, b: Registered): number => a.at - b.at

function registered(run: Callback, method: string): Registered {
  if (typeof run !== "function") throw new InvalidArgumentError(`${method}() takes a function.`)
  return { at: ++registrations, run }
}

/** What a transaction or a savepoint does once its outcome is known. */
export class ScopeCallbacks {
  #commit: Registered[] = []
  #rollback: Registered[] = []

  afterCommit(run: Callback): void {
    this.#commit.push(registered(run, "afterCommit"))
  }

  afterRollback(run: Callback): void {
    this.#rollback.push(registered(run, "afterRollback"))
  }

  /** The place a savepoint opened now has among the registrations. */
  static place(): number {
    return ++registrations
  }

  /** Takes over the lists of a savepoint that was released. */
  adopt(child: ScopeCallbacks): void {
    this.#commit = [...this.#commit, ...child.#commit].sort(byPlace)
    this.adoptRollback(child)
  }

  /** Takes over what a savepoint has to do once the whole transaction is rolled back. */
  adoptRollback(child: ScopeCallbacks): void {
    this.#rollback = [...this.#rollback, ...child.#rollback].sort(byPlace)
  }

  committed(): Callback[] {
    return this.#commit.map(({ run }) => run)
  }

  /** Forgets what was registered after `place` and returns the `afterRollback` callbacks of it. */
  rolledBack(place = 0): Callback[] {
    const undone = this.#rollback.filter(({ at }) => at > place)
    this.#commit = this.#commit.filter(({ at }) => at <= place)
    this.#rollback = this.#rollback.filter(({ at }) => at <= place)
    return undone.map(({ run }) => run)
  }
}

export type CallbackPhase = "after-commit" | "after-rollback"

/** What the event of a callback that throws says about its transaction. */
export interface CallbackSource {
  readonly context: RunContext | undefined
  readonly txId: number | undefined
  readonly attempt: number
  readonly depth: number
  readonly label?: string | undefined
}

function report(source: CallbackSource, phase: CallbackPhase, since: number, error: unknown): void {
  const { context, txId, attempt, depth, label } = source
  if (context?.emit === undefined) {
    const name = phase === "after-commit" ? "afterCommit" : "afterRollback"
    console.error(`sumak ${name} callback threw`, error)
    return
  }
  context.emit({
    phase: "error",
    kind: "transaction",
    txPhase: phase,
    sql: "",
    params: [],
    sensitiveParams: [],
    engine: context.engine,
    target: context.target,
    tables: [],
    txId,
    depth,
    attempt,
    context: context.context,
    label,
    id: allocQueryEventId(),
    durationMs: now() - since,
    error,
  })
}

/** Runs the callbacks one at a time; one that throws is reported and the next one runs. */
export async function runCallbacks(
  callbacks: readonly Callback[],
  phase: CallbackPhase,
  source: CallbackSource,
): Promise<void> {
  for (const run of callbacks) {
    const start = now()
    try {
      await run()
    } catch (error) {
      report(source, phase, start, error)
    }
  }
}
