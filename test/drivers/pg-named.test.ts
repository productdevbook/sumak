import { describe, expect, it } from "vitest"

import { statementNameOf } from "../../src/driver/statement.ts"
import type { PgDriverOptions, PgStatement } from "../../src/drivers/pg.ts"
import { pgDriver } from "../../src/drivers/pg.ts"
import { InvalidConfigError } from "../../src/errors.ts"
import { echo } from "../../src/utils/quote.ts"
import { usersDb } from "../driver/recording-driver.ts"

const stalePlan = () =>
  Object.assign(new Error("cached plan must not change result type"), {
    code: "0A000",
    routine: "RevalidateCachedQuery",
  })

/** A node-postgres client and its server, as far as prepared statements go. */
class Client {
  readonly connection = { parsedStatements: {} as Record<string, string> }
  readonly prepared = new Map<string, string>()
  readonly log: string[] = []
  readonly #failures: ((sent: PgStatement) => Error | undefined)[] = []
  status: "I" | "T" = "I"

  /** Makes the next statement that `fails` accepts reject. */
  failNext(fails: (sent: PgStatement) => boolean, error: Error): void {
    this.#failures.push((sent) => (fails(sent) ? error : undefined))
  }

  getTransactionStatus(): string {
    return this.status
  }

  async query(given: string | PgStatement) {
    const sent = typeof given === "string" ? { text: given } : given
    const { name, text } = sent as PgStatement
    this.log.push(name === undefined ? text : `${name}: ${text}`)
    const at = this.#failures.findIndex((f) => f(sent) !== undefined)
    if (at >= 0) throw this.#failures.splice(at, 1)[0]!(sent)
    if (text === "BEGIN") this.status = "T"
    if (text === "COMMIT" || text === "ROLLBACK") this.status = "I"
    const dropped = /^DEALLOCATE "(.*)"$/.exec(text)
    if (dropped) {
      if (!this.prepared.delete(dropped[1]!)) {
        throw Object.assign(new Error("does not exist"), { code: "26000" })
      }
    }
    if (name !== undefined) {
      const parsed = this.connection.parsedStatements[name]
      if (parsed !== undefined && parsed !== text) {
        throw new Error("Prepared statements must be unique")
      }
      if (parsed === undefined && this.prepared.has(name)) throw new Error("already exists")
      this.prepared.set(name, text)
      this.connection.parsedStatements[name] = text
    }
    return { rows: [] as Record<string, unknown>[], rowCount: 0, command: text }
  }

  release(): void {}
}

function setup(options?: PgDriverOptions) {
  const client = new Client()
  const pool = { query: () => Promise.reject(new Error("not here")), connect: async () => client }
  const driver = pgDriver(pool as never, options)
  const run = (text: string, statementName = statementNameOf(text)) =>
    driver.query(text, [], { statementName })
  return { client, driver, run, names: () => [...client.prepared.values()] }
}

describe("the name of a statement", () => {
  it("is 48 bits of FNV-1a over the UTF-8 text, the same in every process", () => {
    expect(statementNameOf("")).toBe("sumak_9ce484222325")
    expect(statementNameOf("a")).toBe("sumak_dc4c8601ec8c")
    expect(statementNameOf("foobar")).toBe("sumak_4171f73967e8")
    expect(statementNameOf("é")).toBe("sumak_1707b7181e01")
  })

  it("is the name of a compiled query", () => {
    const db = usersDb("pg", setup().driver)
    const query = db.selectFrom("users").select("id").toCompiled()
    expect(query.statementName).toBe(statementNameOf('SELECT "id" FROM "users"'))
    expect(query.statementName).toMatch(/^sumak_[0-9a-f]{12}$/)
  })
})

describe("pgDriver(pool, { namedStatements })", () => {
  it("keeps the most recently used max, and deallocates the others", async () => {
    const { client, run, names } = setup({ namedStatements: { max: 2 } })
    for (const text of ["A", "B", "A", "C"]) await run(text)
    expect(names()).toEqual(["A", "C"])
    expect(client.connection.parsedStatements).toEqual({
      [statementNameOf("A")]: "A",
      [statementNameOf("C")]: "C",
    })
    expect(client.log).toEqual([
      `${statementNameOf("A")}: A`,
      `${statementNameOf("B")}: B`,
      `${statementNameOf("A")}: A`,
      `DEALLOCATE "${statementNameOf("B")}"`,
      `${statementNameOf("C")}: C`,
    ])
  })

  it("keeps 256 by default", async () => {
    const { client, run } = setup()
    for (let i = 0; i < 300; i++) await run(`SELECT ${i}`)
    expect(client.prepared.size).toBe(256)
    expect(client.log.filter((sql) => sql.startsWith("DEALLOCATE"))).toHaveLength(44)
  })

  it("false names nothing and says so", async () => {
    const { client, driver, run } = setup({ namedStatements: false })
    await driver.transaction!((tx) => tx.query("A", [], { statementName: "sumak_a" }), {})
    await expect(run("A")).rejects.toThrow("not here")
    expect(client.log).toEqual(["BEGIN", "A", "COMMIT"])
    expect(driver.capabilities.namedStatements).toBe(false)
  })

  it("sends the second of two texts with one name without it", async () => {
    const { client, run } = setup()
    await run("A", "sumak_same")
    await run("B", "sumak_same")
    await run("A", "sumak_same")
    expect(client.log).toEqual(["sumak_same: A", "B", "sumak_same: A"])
  })

  it.each([0, -1, 1.5, Number.NaN, "5"])("refuses max: %s", (max) => {
    const make = () => pgDriver(new Client() as never, { namedStatements: { max: max as number } })
    expect(make).toThrow(InvalidConfigError)
    expect(make).toThrow(`namedStatements.max must be a positive integer, got ${echo(max)}`)
  })

  it("a statement the server refused to parse takes no place", async () => {
    const { client, run, names } = setup({ namedStatements: { max: 1 } })
    client.failNext((s) => s.text === "BAD", new Error("syntax error"))
    await expect(run("BAD")).rejects.toThrow("syntax error")
    await run("A")
    expect(names()).toEqual(["A"])
    expect(client.log.some((sql) => sql.startsWith("DEALLOCATE"))).toBe(false)
  })
})

describe("a plan that no longer fits its table", () => {
  const name = statementNameOf("A")

  it("outside a transaction is dropped and the statement sent again, once", async () => {
    const { client, run } = setup()
    await run("A")
    client.failNext((s) => s.name === name, stalePlan())
    await run("A")
    expect(client.log).toEqual([`${name}: A`, `${name}: A`, `DEALLOCATE "${name}"`, `${name}: A`])

    client.failNext((s) => s.name === name, stalePlan())
    client.failNext((s) => s.name === name, stalePlan())
    await expect(run("A")).rejects.toMatchObject({ code: "0A000" })
  })

  it("in a transaction rejects, and the name goes before the next statement after it", async () => {
    const { client, driver, run } = setup()
    await run("A")
    client.failNext((s) => s.name === name, stalePlan())
    client.log.length = 0
    await expect(
      driver.transaction!((tx) => tx.query("A", [], { statementName: name }), {}),
    ).rejects.toMatchObject({ code: "0A000" })
    await run("A")
    expect(client.log).toEqual([
      "BEGIN",
      `${name}: A`,
      "ROLLBACK",
      `DEALLOCATE "${name}"`,
      `${name}: A`,
    ])
  })

  it("does not repeat a statement that fails with 0A000 the first time", async () => {
    const { client, run } = setup()
    client.failNext(
      (s) => s.text === "A",
      Object.assign(new Error("not supported"), { code: "0A000", routine: "transformX" }),
    )
    await expect(run("A")).rejects.toThrow("not supported")
    expect(client.log).toHaveLength(1)
  })
})
