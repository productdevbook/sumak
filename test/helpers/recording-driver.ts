import type { Driver } from "../../src/driver/types.ts"

/** What a server with a free lock and an own lock wait of 7 answers to the statements of a lock. */
function healthy(sql: string): unknown {
  if (sql.includes("GET_LOCK")) return 1
  if (sql.includes("pg_try_advisory")) return true
  return sql.includes("sp_getapplock") ? 0 : 7
}

/** A pool that writes down every statement; each call, transaction and pin takes the next connection. */
export function recordingPool(failOn?: RegExp) {
  const log: { conn: number; sql: string }[] = []
  let next = 0
  const on = (conn: () => number): Driver => {
    const run = (sql: string): void => {
      log.push({ conn: conn(), sql })
      if (failOn?.test(sql)) throw new Error("boom")
    }
    return {
      async query(sql) {
        run(sql)
        return [{ code: healthy(sql) }]
      },
      async execute(sql) {
        run(sql)
        return { affected: 0 }
      },
    }
  }
  const scope = (id: number): Driver => ({
    ...on(() => id),
    async transaction(fn) {
      log.push({ conn: id, sql: "BEGIN" })
      try {
        const result = await fn(on(() => id))
        log.push({ conn: id, sql: "COMMIT" })
        return result
      } catch (error) {
        log.push({ conn: id, sql: "ROLLBACK" })
        throw error
      }
    },
  })
  const driver: Driver = {
    ...on(() => ++next),
    transaction: (fn, options) => scope(++next).transaction!(fn, options),
    pin: (fn) => fn(scope(++next)),
  }
  return { driver, log }
}
