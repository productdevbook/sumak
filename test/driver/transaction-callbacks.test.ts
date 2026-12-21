import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver, OnQueryListener, QueryEvent } from "../../src/driver/types.ts"
import { InvalidArgumentError, TransactionClosedError } from "../../src/errors.ts"
import { serial, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import { mockDriver } from "../helpers/driver.ts"
import { clientError, rejection } from "../helpers/errors.ts"
import { mockPgPool, recordingDriver, tick, usersDb } from "./recording-driver.ts"

/** Statements and callbacks land in one list, in the order they happened. */
function setup(fail: (sql: string) => Error | undefined = () => undefined, listen = true) {
  const log: string[] = []
  const events: QueryEvent[] = []
  const send = async (sql: string): Promise<void> => {
    log.push(sql)
    const error = fail(sql)
    if (error) throw error
  }
  const driver = {
    connection: "single" as const,
    async query(sql: string) {
      await send(sql)
      return []
    },
    async execute(sql: string) {
      await send(sql)
      return { affected: 1 }
    },
  }
  const onQuery: OnQueryListener | undefined = listen ? (e) => events.push(e) : undefined
  const note = (text: string) => () => void log.push(text)
  return { db: usersDb("pg", driver, onQuery), log, events, note }
}

const boom = () => Promise.reject(new Error("boom"))

afterEach(() => {
  vi.restoreAllMocks()
})

describe("trx.afterCommit()", () => {
  it("runs after COMMIT, one at a time in order, before db.transaction() resolves", async () => {
    const { db, log, note } = setup()
    await db.transaction(async (trx) => {
      trx.afterCommit(async () => {
        log.push("first starts")
        await tick()
        log.push("first ends")
      })
      trx.afterCommit(note("second"))
      trx.afterRollback(note("rolled back"))
    })
    log.push("resolved")
    expect(log).toEqual(["BEGIN", "COMMIT", "first starts", "first ends", "second", "resolved"])
  })

  it("runs when the connection is free again", async () => {
    const pool = mockPgPool()
    const { pgDriver } = await import("../../src/drivers/pg.ts")
    const db = usersDb("pg", pgDriver(pool as never))
    let released: unknown[] = []
    await db.transaction(async (trx) => {
      trx.afterCommit(() => {
        released = [...pool.clients[0]!.released]
      })
    })
    expect(released).toEqual([undefined])

    const single = setup()
    await single.db.transaction(async (trx) => {
      trx.afterCommit(() => single.db.selectFrom("users").select("id").many())
    })
    expect(single.log).toEqual(["BEGIN", "COMMIT", expect.stringMatching(/^SELECT/)])
  })

  it("does not run when the callback throws or COMMIT fails", async () => {
    const thrown = setup()
    await rejection(
      thrown.db.transaction(async (trx) => {
        trx.afterCommit(thrown.note("committed"))
        trx.afterRollback(thrown.note("rolled back"))
        await boom()
      }),
    )
    expect(thrown.log).toEqual(["BEGIN", "ROLLBACK", "rolled back"])

    const refused = setup((sql) =>
      sql === "COMMIT" ? clientError("deferred", { code: "23503" }) : undefined,
    )
    await rejection(
      refused.db.transaction(async (trx) => {
        trx.afterCommit(refused.note("committed"))
        trx.afterRollback(refused.note("rolled back"))
      }),
    )
    expect(refused.log).toEqual(["BEGIN", "COMMIT", "ROLLBACK", "rolled back"])
  })

  it("runs neither list when the connection is lost during COMMIT", async () => {
    const lost = () => clientError("terminating connection", { code: "57P01" })
    const { db, log, note } = setup((sql) => (sql === "COMMIT" ? lost() : undefined))
    const error = await rejection(
      db.transaction(async (trx) => {
        trx.afterCommit(note("committed"))
        trx.afterRollback(note("rolled back"))
      }),
    )
    expect(error).toMatchObject({ kind: "connection" })
    expect(log).not.toContain("committed")
    expect(log).not.toContain("rolled back")

    const ran: string[] = []
    const inner = mockDriver("pg", {
      connection: "single" as const,
      query: async () => [],
      execute: async () => ({ affected: 0 }),
    })
    const pooled: Omit<Driver, "capabilities"> = {
      connection: "pooled",
      query: inner.query,
      execute: inner.execute,
      async transaction(fn) {
        await fn(inner)
        throw lost()
      },
    }
    await rejection(
      usersDb("pg", pooled).transaction(async (trx) => {
        trx.afterCommit(() => ran.push("committed"))
        trx.afterRollback(() => ran.push("rolled back"))
      }),
    )
    expect(ran).toEqual([])
  })

  it("is refused once the transaction has ended, and takes only a function", async () => {
    const { db } = setup()
    let late: (() => void) | undefined
    await db.transaction(async (trx) => {
      late = () => trx.afterCommit(() => {})
      expect(() => trx.afterCommit("later" as never)).toThrow(InvalidArgumentError)
    })
    expect(late).toThrow(TransactionClosedError)
  })

  it("exists on the transaction's instance only, use() and withSchema() included", async () => {
    const { db, log, note } = setup()
    expect(db).not.toHaveProperty("afterCommit")
    // @ts-expect-error a plain instance has no transaction to wait for
    void db.afterCommit
    await db.connection(async (conn) => {
      expect(conn).not.toHaveProperty("afterCommit")
    })
    await db.transaction(async (trx) => {
      expectTypeOf(trx.use().afterCommit).toEqualTypeOf<(fn: () => unknown) => void>()
      trx.use().afterCommit(note("use"))
      trx.withSchema("app").afterCommit(note("withSchema"))
    })
    expect(log).toEqual(["BEGIN", "COMMIT", "use", "withSchema"])
  })
})

describe("trx.afterRollback()", () => {
  it("runs also when ROLLBACK failed", async () => {
    const { db, log, note } = setup((sql) =>
      sql === "ROLLBACK" ? new Error("no answer") : undefined,
    )
    const error = await rejection(
      db.transaction(async (trx) => {
        trx.afterRollback(note("rolled back"))
        await boom()
      }),
    )
    expect(error).toMatchObject({ message: "boom" })
    expect(log).toEqual(["BEGIN", "ROLLBACK", "rolled back"])
  })

  it("follows the ROLLBACK of an aborted transaction, which rejects at once", async () => {
    const { db, log, note } = setup()
    const controller = new AbortController()
    const run = rejection(
      db.transaction(
        async (trx) => {
          trx.afterCommit(note("committed"))
          trx.afterRollback(note("rolled back"))
          controller.abort()
          await tick(50)
        },
        { signal: controller.signal },
      ),
    )
    expect(await run).toMatchObject({ name: "AbortError" })
    await tick(10)
    expect(log).toEqual(["BEGIN", "ROLLBACK", "rolled back"])
  })

  it("runs for each failed run of a retried transaction", async () => {
    let failures = 2
    const { db, log, note } = setup((sql) =>
      sql.startsWith("UPDATE") && failures-- > 0
        ? clientError("deadlock detected", { code: "40P01" })
        : undefined,
    )
    await db.transaction(
      async (trx) => {
        trx.afterCommit(note("committed"))
        trx.afterRollback(note("rolled back"))
        await trx.update("users").set({ name: "b" }).allRows().exec()
      },
      { retry: { attempts: 3, backoffMs: () => 0 } },
    )
    expect(log.filter((entry) => !entry.startsWith("UPDATE"))).toEqual([
      "BEGIN",
      "ROLLBACK",
      "rolled back",
      "BEGIN",
      "ROLLBACK",
      "rolled back",
      "BEGIN",
      "COMMIT",
      "committed",
    ])
  })
})

describe("callbacks of a savepoint", () => {
  it("a rolled-back savepoint drops afterCommit and runs afterRollback", async () => {
    const { db, log, note } = setup()
    await db.transaction(async (trx) => {
      trx.afterCommit(note("outer"))
      await rejection(
        trx.transaction(async (sp) => {
          sp.afterCommit(note("inner"))
          sp.afterRollback(note("inner rolled back"))
          await boom()
        }),
      )
      log.push("caught")
    })
    expect(log).toEqual([
      "BEGIN",
      'SAVEPOINT "sumak_sp_1"',
      'ROLLBACK TO SAVEPOINT "sumak_sp_1"',
      "inner rolled back",
      "caught",
      "COMMIT",
      "outer",
    ])
  })

  it("lets the afterRollback of a savepoint use the transaction around it", async () => {
    const { db, log } = setup()
    await db.transaction(async (trx) => {
      await rejection(
        trx.transaction(async (sp) => {
          sp.afterRollback(() => trx.selectFrom("users").select("id").many())
          await boom()
        }),
      )
    })
    expect(log.at(-2)).toMatch(/^SELECT/)
  })

  it("a released savepoint hands both lists to the transaction, in registration order", async () => {
    const committed = setup()
    await committed.db.transaction(async (trx) => {
      trx.afterCommit(committed.note("1"))
      await trx.transaction(async (sp) => {
        sp.afterCommit(committed.note("2"))
        trx.afterCommit(committed.note("3"))
        await sp.transaction(async (deep) => deep.afterCommit(committed.note("4")))
      })
      trx.afterCommit(committed.note("5"))
    })
    expect(committed.log.slice(-6)).toEqual(["COMMIT", "1", "2", "3", "4", "5"])

    const undone = setup()
    await rejection(
      undone.db.transaction(async (trx) => {
        await trx.transaction(async (sp) => {
          sp.afterRollback(undone.note("inner"))
          sp.afterCommit(undone.note("committed"))
        })
        trx.afterRollback(undone.note("outer"))
        await boom()
      }),
    )
    expect(undone.log.slice(-3)).toEqual(["ROLLBACK", "inner", "outer"])
  })

  it("waits for ROLLBACK when ROLLBACK TO failed", async () => {
    const { db, log, note } = setup((sql) =>
      sql.startsWith("ROLLBACK TO") ? new Error("no such savepoint") : undefined,
    )
    await rejection(
      db.transaction(async (trx) => {
        await rejection(
          trx.transaction(async (sp) => {
            sp.afterRollback(note("inner"))
            await boom()
          }),
        )
      }),
    )
    expect(log.slice(-2)).toEqual(["ROLLBACK", "inner"])
  })
})

describe("a callback that throws", () => {
  const cause = new Error("queue is down")

  it("does not reject the transaction and does not stop the next one", async () => {
    const { db, log, events, note } = setup()
    const value = await db.transaction(
      async (trx) => {
        trx.afterCommit(() => Promise.reject(cause))
        trx.afterCommit(note("next"))
        return 7
      },
      { label: "sign up" },
    )
    expect(value).toBe(7)
    expect(log.at(-1)).toBe("next")
    const [begin, commit, failed, ...rest] = events
    expect(rest).toEqual([])
    expect(commit).toMatchObject({ txPhase: "commit", phase: "end" })
    expect(failed).toMatchObject({
      phase: "error",
      kind: "transaction",
      txPhase: "after-commit",
      txId: begin!.id,
      sql: "",
      params: [],
      depth: 1,
      attempt: 1,
      label: "sign up",
      error: cause,
      durationMs: expect.any(Number),
    })
    expect(failed!.id).not.toBe(begin!.id)
  })

  it("is an after-rollback event when the transaction rolled back", async () => {
    const { db, events } = setup()
    const error = await rejection(
      db.transaction(async (trx) => {
        trx.afterRollback(() => {
          throw cause
        })
        await boom()
      }),
    )
    expect(error).toMatchObject({ message: "boom" })
    expect(events.map((e) => e.txPhase)).toEqual(["begin", "rollback", "after-rollback"])
    expect(events.at(-1)).toMatchObject({ error: cause, txId: events[0]!.id })
  })

  it("is one line of the log option", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const users = { id: serial().primaryKey(), name: text().notNull() }
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({ tables: { users } }),
      driver: recordingDriver("single"),
      log: "errors",
    })
    await db.transaction(async (trx) => trx.afterCommit(() => Promise.reject(cause)))
    expect(spy).toHaveBeenCalledOnce()
    expect(spy.mock.calls[0]![0]).toMatch(/^after-commit callback \(/)
  })

  it("goes to console.error without a listener", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const { db } = setup(undefined, false)
    await db.transaction(async (trx) => {
      trx.afterCommit(() => {
        throw cause
      })
    })
    expect(spy.mock.calls).toEqual([["sumak afterCommit callback threw", cause]])
  })
})
