import type { Dialect } from "../dialect/types.ts"
import type { ChannelListener } from "../driver/listen.ts"
import { assertTransactionOptions } from "../driver/transaction.ts"
import { AbortError } from "../driver/types.ts"
import type {
  Driver,
  DriverCapabilities,
  IsolationLevel,
  TransactionOptions,
} from "../driver/types.ts"
import {
  DbError,
  InvalidParameterError,
  QueryTimeoutError,
  TransactionClosedError,
  UnsupportedDialectFeatureError,
  UnsupportedDriverFeatureError,
} from "../errors.ts"
import type { DbErrorKind } from "../errors.ts"
import type { CompiledQuery, SQLDialect } from "../types.ts"
import { check, equal, isA, rejection, thrownValue, timed, within } from "./assert.ts"
import type { ContractDb } from "./database.ts"

/** What a case runs with. */
export interface CaseContext {
  readonly dialect: Dialect
  readonly driver: Driver
  /** What the target says the driver can do. */
  readonly declared: DriverCapabilities
  readonly db: ContractDb
  readonly connections: number
  /** How many calls the driver has received. */
  readonly calls: () => number
}

type Run = (c: CaseContext) => Promise<void>

/** What `<name>.refused` does in place of a case the driver cannot run. */
interface Refusal {
  /** The feature the error names. */
  readonly feature: RegExp
  /** Tried on the handle of an open transaction. */
  readonly nested?: true
  readonly attempt: (c: CaseContext) => Promise<unknown>
}

export interface ContractCase {
  readonly name: string
  /** Whether the case needs the tables of the kit; one without them needs no database. */
  readonly tables: boolean
  readonly run: Run
}

type Db = ContractDb
type Declared = Pick<CaseContext, "dialect"> & { readonly can: DriverCapabilities }

const LEVELS: readonly IsolationLevel[] = [
  "READ UNCOMMITTED",
  "READ COMMITTED",
  "REPEATABLE READ",
  "SERIALIZABLE",
  "SNAPSHOT",
]
const OTHER_OPTIONS: readonly TransactionOptions[] = [
  { readOnly: true },
  { deferrable: true },
  { consistentSnapshot: true },
  { locking: "DEFERRED" },
  { locking: "IMMEDIATE" },
  { locking: "EXCLUSIVE" },
]
const STREAMED = 1000
/** How long a driver has to answer simple queries before it counts as stuck. */
export const ANSWER_MS = 5000
/** More rows than one INSERT of `copyInto()` holds, so some are written before the source fails. */
const COPIED = 1500

const plain = (sql: string): CompiledQuery => ({ sql, params: [] })
const email = (id: number): string => `e${id}@example.com`
const row = (id: number, name = `row ${id}`) => ({ id, name })
const rows = (count: number) => Array.from({ length: count }, (_, i) => row(i + 1))
const add = (db: Db, id: number) => db.insertInto("sumak_conf_rows").values(row(id))
const all = (db: Db) => db.selectFrom("sumak_conf_rows").select("id").orderBy("id")
const stored = async (db: Db): Promise<number[]> => (await all(db).many()).map(({ id }) => id)

/** Runs `count` queries at once: a connection that was not given back, or is broken, fails them. */
export async function assertAnswers(db: Db, count: number): Promise<void> {
  const queries = Array.from({ length: count }, () => db.executeCompiled(plain("SELECT 1 AS one")))
  const what = `${count} concurrent queries`
  const answers = await within(ANSWER_MS, Promise.all(queries), what)
  for (const answer of answers) equal(Number(answer[0]?.one), 1, what)
}

async function assertRefused(c: CaseContext, refusal: Refusal): Promise<void> {
  const { feature, attempt, nested } = refusal
  if (nested) {
    const inner: Refusal = { feature, attempt }
    return c.db.transaction((trx) => assertRefused({ ...c, db: trx }, inner))
  }
  const before = c.calls()
  const error = await rejection(() => attempt(c), "a refused call")
  check(
    error instanceof UnsupportedDriverFeatureError ||
      error instanceof UnsupportedDialectFeatureError,
    `expected an unsupported-feature error, got ${String(error)}`,
    error,
  )
  check(
    feature.test(error.feature),
    `the error names "${error.feature}", expected ${String(feature)}`,
    error,
  )
  if (error instanceof UnsupportedDriverFeatureError && c.driver.name !== undefined) {
    check(error.message.includes(c.driver.name), `"${error.message}" does not name the driver`)
  }
  equal(c.calls(), before, "calls that reached the driver")
}

async function assertKind(kind: DbErrorKind, run: () => Promise<unknown>): Promise<void> {
  const error = await rejection(run, kind)
  isA(error, DbError, kind)
  equal(error.kind, kind, "DbError.kind")
}

function slowQuery(dialect: SQLDialect, seconds: number): CompiledQuery {
  switch (dialect) {
    case "pg":
      return plain(`SELECT pg_sleep(${seconds})`)
    case "mysql":
      return plain(`SELECT SLEEP(${seconds}) AS slept`)
    case "mssql":
      return plain(`WAITFOR DELAY '00:00:${String(seconds).padStart(2, "0")}'`)
    case "sqlite":
      return plain(
        `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${seconds}000000) SELECT count(*) AS n FROM n`,
      )
  }
}

/** A statement that outlives every limit below, and ends by itself where nothing can stop it. */
const slow = ({ dialect, declared }: CaseContext): CompiledQuery =>
  slowQuery(dialect.name, declared.cancel === "server" ? 30 : 4)

const LATE_SECONDS = 2
/** Writes a row after {@link LATE_SECONDS}, unless the server was told to stop. */
const LATE: Partial<Record<SQLDialect, string>> = {
  pg: `INSERT INTO sumak_conf_rows (id, name) SELECT 77, 'late' || pg_sleep(${LATE_SECONDS})::text`,
  // MySQL still inserts the row of a select list whose SLEEP was killed; SLEEP then gives 1.
  mysql: `INSERT INTO sumak_conf_rows (id, name) SELECT 77, 'late' FROM DUAL WHERE SLEEP(${LATE_SECONDS}) = 0`,
  mssql: `WAITFOR DELAY '00:00:0${LATE_SECONDS}'; INSERT INTO sumak_conf_rows (id, name) VALUES (77, 'late')`,
}

/** `cancel: "server"` has to stop the statement, not only the call. */
async function assertStopped({ db, dialect }: CaseContext): Promise<void> {
  const sql = LATE[dialect.name]
  if (sql === undefined) return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 200)
  try {
    const { signal } = controller
    const write = () => db.executeCompiledNoRows(plain(sql), { signal })
    isA(await rejection(write, "an aborted write"), AbortError, "an aborted write")
  } finally {
    clearTimeout(timer)
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, LATE_SECONDS * 1000)
  })
  equal(await stored(db), [], "rows written by a statement the driver says it stopped")
}

/** The server has to keep a statement that was sent under a name. */
async function assertNamed(driver: Driver): Promise<void> {
  const name = "sumak_conf_named"
  const run = async (on: Driver) => {
    await on.query("SELECT 1 AS one", [], { statementName: name })
    return on.query(`SELECT name FROM pg_prepared_statements WHERE name = '${name}'`, [])
  }
  const kept = await (driver.transaction ? driver.transaction(run, {}) : run(driver))
  equal(kept.length, 1, "statements the server keeps under the name given")
}

/** Such a client would store another integer, so the driver has to refuse it. */
async function assertRefusesUnsafe(db: Db): Promise<void> {
  for (const big of [9007199254740993n, -9007199254740993n]) {
    const write = () => db.insertInto("sumak_conf_values").values({ id: 4, big }).exec()
    isA(await rejection(write, "a bigint past 2^53"), InvalidParameterError, "a bigint past 2^53")
  }
  const ids = await db.selectFrom("sumak_conf_values").select("id").orderBy("id").many()
  equal(ids, [{ id: 1 }, { id: 2 }, { id: 3 }], "rows after the refused bigints")
}

const CHANNEL = 'Sumak conf "a"'
/** Ends every connection that listens, as a restart of the server does. */
const TERMINATE =
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND query ILIKE 'listen \"sumak conf%'"

/** The payloads of the next `count` messages; fewer when the listener ends. */
async function heard(listener: ChannelListener, count: number): Promise<string[]> {
  const payloads: string[] = []
  const read = async (): Promise<void> => {
    for await (const { channel, payload } of listener) {
      equal(channel, CHANNEL, "the channel")
      if (payloads.push(payload) === count) break
    }
  }
  await within(ANSWER_MS, read(), `${count} messages`)
  return payloads
}

const SETTING = "sumak_conf.tenant"
const READ_SETTING: Record<Exclude<SQLDialect, "sqlite">, string> = {
  pg: `SELECT current_setting('${SETTING}', true) AS value`,
  mysql: `SELECT @${SETTING} AS value`,
  mssql: `SELECT SESSION_CONTEXT(N'${SETTING}') AS value`,
}

/** How the server shows that an option took effect, where it does. */
function evidence(dialect: SQLDialect, options: TransactionOptions): [string, unknown] | undefined {
  const { isolation, readOnly, deferrable } = options
  if (dialect === "pg") {
    const setting = (name: string) => `SELECT current_setting('${name}') AS value`
    if (isolation) return [setting("transaction_isolation"), isolation.toLowerCase()]
    if (readOnly) return [setting("transaction_read_only"), "on"]
    if (deferrable) return [setting("transaction_deferrable"), "on"]
  }
  if (dialect === "mssql" && isolation) {
    const sql =
      "SELECT transaction_isolation_level AS value FROM sys.dm_exec_sessions WHERE session_id = @@SPID"
    return [sql, LEVELS.indexOf(isolation) + 1]
  }
  return undefined
}

/** A client may lack an option its database has; it then says so instead of ignoring it. */
async function refusedByDriver(db: Db, options: TransactionOptions): Promise<boolean> {
  try {
    await db.transaction(async () => {}, options)
    return false
  } catch (error) {
    if (error instanceof UnsupportedDriverFeatureError) return true
    throw error
  }
}

/** MySQL does not name the level of a transaction, but its default would hide such a commit. */
function seesCommits(c: CaseContext, { isolation }: TransactionOptions): boolean {
  return (
    c.dialect.name === "mysql" &&
    (isolation === "READ COMMITTED" || isolation === "READ UNCOMMITTED") &&
    c.driver.connection !== "single" &&
    c.connections > 1
  )
}

async function assertOption(c: CaseContext, options: TransactionOptions): Promise<void> {
  const { db, dialect, declared } = c
  let allowed = options.isolation === undefined || declared.isolation.includes(options.isolation)
  try {
    assertTransactionOptions(dialect.name, options)
  } catch {
    allowed = false
  }
  if (!allowed) {
    const feature = new RegExp(Object.keys(options)[0]!)
    return assertRefused(c, { feature, attempt: () => db.transaction(async () => {}, options) })
  }
  const what = JSON.stringify(options)
  if (options.isolation === undefined && (await refusedByDriver(db, options))) return
  const proof = evidence(dialect.name, options)
  await db.transaction(async (trx) => {
    if (proof) {
      const [found] = await trx.executeCompiled(plain(proof[0]))
      equal(found?.value, proof[1], what)
    }
    equal(await stored(trx), [], what)
  }, options)
  if (seesCommits(c, options)) {
    await db.transaction(async (trx) => {
      equal(await stored(trx), [], what)
      await add(db, 1).exec()
      equal(await stored(trx), [1], `rows committed meanwhile, with ${what}`)
    }, options)
    await db.deleteFrom("sumak_conf_rows").allRows().exec()
  }
  const write = () => db.transaction((trx) => add(trx, 1).exec(), options)
  if (options.readOnly) {
    isA(await rejection(write, `a write with ${what}`), DbError, what)
    equal(await stored(db), [], `rows after a write with ${what}`)
    return
  }
  equal((await write()).affected, 1, `a write with ${what}`)
  equal((await db.deleteFrom("sumak_conf_rows").allRows().exec()).affected, 1, what)
}

async function readSome(db: Db, count: number, batchSize = 100): Promise<number> {
  let seen = 0
  for await (const { id } of all(db).stream({ batchSize })) {
    seen++
    equal(id, seen, "the streamed row")
    if (seen === count) break
  }
  return seen
}

const interactive = ({ can }: Declared): boolean => can.transactions === "interactive"
const canBatch = ({ can }: Declared): boolean => can.transactions !== "none"
const canPin = (driver: Driver): boolean =>
  driver.pin !== undefined || driver.connection === "single"

const noTransaction: Refusal = {
  feature: /^transactions$/,
  attempt: ({ db }) => db.transaction(async () => {}),
}
const noTimeout: Refusal = {
  feature: /^timeoutMs$/,
  attempt: (c) => c.db.executeCompiled(slow(c), { timeoutMs: 200 }),
}
const noStream: Refusal = { feature: /^stream$/, attempt: ({ db }) => readSome(db, 1) }

interface Definition {
  readonly run: Run
  readonly tables?: false
  /** Says what replaces the case when the capabilities rule it out. */
  readonly refusal?: (declared: Declared) => Refusal | undefined
}

const onlyInteractive = (d: Declared): Refusal | undefined =>
  interactive(d) ? undefined : noTransaction

const CASES: Readonly<Record<string, Definition>> = {
  "capabilities.consistent": {
    tables: false,
    async run({ driver, declared }) {
      equal(driver.capabilities, declared, "capabilities")
      const { transactions } = driver.capabilities
      check(
        transactions !== "none" || driver.batch === undefined,
        'the driver declares transactions: "none" but has batch()',
      )
      for (const [name, there] of [
        ["stream", driver.stream !== undefined],
        ["copy", driver.copy !== undefined],
        ["listen", driver.listen !== undefined],
      ] as const) {
        equal(
          there,
          (driver.capabilities[name] ?? false) !== false,
          `whether the driver has ${name}()`,
        )
      }
      if (declared.namedStatements && declared.dialect === "pg") await assertNamed(driver)
    },
  },

  "params.roundtrip": {
    async run({ db, declared }) {
      const safe = declared.integers === "safe"
      const widest = safe ? 9007199254740991n : 9007199254740993n
      const given = {
        id: 1,
        note: `it's "quoted", a \\ and é 🙂`,
        flag: true,
        small: -7,
        real: 0.1,
        big: widest,
        at: new Date("2024-02-29T12:34:56.123Z"),
        raw: new Uint8Array([0, 39, 92, 128, 255]),
        doc: { text: `it's "\\"`, list: [1, "two", null, false], nested: { deep: 1.5 } },
      }
      const empty = {
        id: 2,
        note: null,
        flag: null,
        small: null,
        real: null,
        big: null,
        at: null,
        raw: null,
        doc: null,
      }
      const no = { ...given, id: 3, flag: false, big: -widest, note: "" }
      for (const values of [given, empty, no]) {
        await db.insertInto("sumak_conf_values").values(values).exec()
        const found = await db
          .selectFrom("sumak_conf_values")
          .selectAll()
          .where(({ sumak_conf_values: t }) => t.id.eq(values.id))
          .one()
        for (const [column, value] of Object.entries(values)) {
          equal(found[column as keyof typeof found], value, `column "${column}"`)
        }
      }
      const text = db
        .selectFrom("sumak_conf_values")
        .select("id")
        .where(({ sumak_conf_values: t }) => t.note.eq(given.note))
      equal(await text.many(), [{ id: 1 }], "the row found by its text")
      const big = db
        .selectFrom("sumak_conf_values")
        .select("id")
        .where(({ sumak_conf_values: t }) => t.big.eq(given.big))
      equal(await big.many(), [{ id: 1 }], "the row found by its bigint")
      if (safe) await assertRefusesUnsafe(db)
      if (declared.maxParameters === undefined) return
      const ids = Array.from({ length: declared.maxParameters }, (_, i) => i + 1)
      const listed = db
        .selectFrom("sumak_conf_values")
        .select("id")
        .where(({ sumak_conf_values: t }) => t.id.in(ids))
      equal((await listed.many()).length, Math.min(3, ids.length), "rows found by every parameter")
    },
  },

  "affected.counts": {
    async run({ db }) {
      const three = db.insertInto("sumak_conf_rows").values([row(1), row(2), row(3)])
      equal((await three.exec()).affected, 3, "affected by the insert")
      const rename = (above: number) =>
        db
          .update("sumak_conf_rows")
          .set({ name: "renamed" })
          .where(({ sumak_conf_rows: t }) => t.id.gt(above))
      equal((await rename(9).exec()).affected, 0, "affected by an update of no row")
      equal((await rename(1).exec()).affected, 2, "affected by an update of two rows")
      const remove = db.deleteFrom("sumak_conf_rows").where(({ sumak_conf_rows: t }) => t.id.lt(3))
      equal((await remove.exec()).affected, 2, "affected by the delete")
    },
  },

  "returning.rows": {
    async run({ db }) {
      const inserted = await db
        .insertInto("sumak_conf_rows")
        .values([row(1), row(2)])
        .returning("id", "name")
        .many()
      const sorted = [...inserted].sort((a, b) => a.id - b.id)
      equal(sorted, [row(1), row(2)], "the returned rows")
      equal(await stored(db), [1, 2], "the stored rows")
      const { affected } = await add(db, 3).returning("id").exec()
      equal(affected, 1, "affected by an insert that returns its row")
    },
    refusal: ({ dialect }) =>
      dialect.supports("RETURNING") || dialect.name === "mssql"
        ? undefined
        : { feature: /RETURNING/, attempt: ({ db }) => add(db, 1).returning("id").many() },
  },

  insertid: {
    async run({ db, dialect }) {
      const known = dialect.name === "mysql" || dialect.name === "sqlite"
      for (const name of ["first", "second"]) {
        const { insertId } = await db.insertInto("sumak_conf_serials").values({ name }).exec()
        const { id } = await db
          .selectFrom("sumak_conf_serials")
          .select("id")
          .where(({ sumak_conf_serials: t }) => t.name.eq(name))
          .one()
        equal(insertId, known ? id : undefined, "insertId")
      }
      const { insertId } = await db.deleteFrom("sumak_conf_serials").allRows().exec()
      equal(insertId, undefined, "insertId of a delete")
    },
  },

  "errors.kinds": {
    async run({ db }) {
      const parent = (id: number, address: string | null, score?: number) =>
        db
          .insertInto("sumak_conf_parents")
          .values({ id, email: address as string, ...(score === undefined ? {} : { score }) })
          .exec()
      const child = (id: number, parent_id: number) =>
        db.insertInto("sumak_conf_children").values({ id, parent_id }).exec()
      await parent(1, email(1), 5)
      await child(1, 1)
      await assertKind("unique", () => parent(1, email(2)))
      await assertKind("unique", () => parent(2, email(1)))
      await assertKind("notNull", () => parent(2, null))
      await assertKind("check", () => parent(2, email(2), -1))
      await assertKind("foreignKey", () => child(2, 9))
      await assertKind("foreignKey", () => db.deleteFrom("sumak_conf_parents").allRows().exec())
    },
  },

  "abort.before": {
    async run({ db, declared }) {
      const signal = AbortSignal.abort()
      const calls: Record<string, () => Promise<unknown>> = {
        "exec()": () => add(db, 1).exec({ signal }),
        "many()": () => all(db).many({ signal }),
      }
      if (declared.stream !== false) {
        calls["stream()"] = async () => {
          await all(db).stream({ signal })[Symbol.asyncIterator]().next()
        }
      }
      if (declared.transactions === "interactive") {
        calls["transaction()"] = () => db.transaction((trx) => add(trx, 2).exec(), { signal })
      }
      if (declared.transactions !== "none") {
        calls["batch()"] = () => db.batch([add(db, 3), add(db, 4)], { signal })
      }
      for (const [name, call] of Object.entries(calls)) {
        isA(await rejection(call, name), AbortError, name)
      }
      equal(await stored(db), [], "rows written by the aborted calls")
    },
  },

  "abort.during": {
    async run(c) {
      if (c.declared.cancel === "server") await assertStopped(c)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 200)
      try {
        const { signal } = controller
        const { value: error, took } = await timed(() =>
          rejection(() => c.db.executeCompiled(slow(c), { signal }), "an aborted statement"),
        )
        isA(error, AbortError, "an aborted statement")
        check(took < 2000, `the call rejected ${Math.round(took)} ms after it began`)
      } finally {
        clearTimeout(timer)
      }
      equal((await add(c.db, 1).exec()).affected, 1, "a statement after the aborted one")
    },
    refusal: ({ can }) => (can.cancel === "none" ? noTimeout : undefined),
  },

  "timeout.statement": {
    async run(c) {
      const { value: error, took } = await timed(() =>
        rejection(() => c.db.executeCompiled(slow(c), { timeoutMs: 200 }), "a timed statement"),
      )
      isA(error, QueryTimeoutError, "a timed statement")
      check(took < 2000, `the call rejected ${Math.round(took)} ms after it began`)
      equal((await add(c.db, 1).exec()).affected, 1, "a statement after the timeout")
    },
    refusal: ({ can }) => (can.cancel === "none" ? noTimeout : undefined),
  },

  "tx.commit": {
    async run({ db }) {
      const value = await db.transaction(async (trx) => {
        await add(trx, 1).exec()
        await add(trx, 2).exec()
        return stored(trx)
      })
      equal(value, [1, 2], "what the callback returned")
      equal(await stored(db), [1, 2], "rows after COMMIT")
    },
    refusal: onlyInteractive,
  },

  "tx.rollback": {
    async run({ db }) {
      const thrown = thrownValue()
      const run = () =>
        db.transaction(async (trx) => {
          await add(trx, 1).exec()
          throw thrown
        })
      const error = await rejection(run, "a transaction whose callback throws")
      check(error === thrown, "the callback's error came back changed", error)
      equal(await stored(db), [], "rows after ROLLBACK")

      // Whether a failed statement ends the transaction differs; a success must mean COMMIT.
      const swallowed = db.transaction(async (trx) => {
        await add(trx, 1).exec()
        await rejection(() => add(trx, 1).exec(), "a duplicate key")
      })
      const committed = await swallowed.then(
        () => true,
        () => false,
      )
      equal(await stored(db), committed ? [1] : [], "rows after a swallowed failure")
    },
    refusal: onlyInteractive,
  },

  "tx.savepoint": {
    async run({ db }) {
      await db.transaction(async (trx) => {
        await add(trx, 1).exec()
        const thrown = thrownValue()
        const inner = () =>
          trx.transaction(async (sp) => {
            await add(sp, 2).exec()
            throw thrown
          })
        check((await rejection(inner, "a savepoint")) === thrown, "the error came back changed")
        const failing = () => trx.transaction((sp) => add(sp, 1).exec())
        await assertKind("unique", failing)
        await trx.transaction((sp) => add(sp, 3).exec())
      })
      equal(await stored(db), [1, 3], "rows after COMMIT")
    },
    refusal(d) {
      if (!interactive(d)) return noTransaction
      if (d.can.savepoints) return undefined
      return {
        feature: /^savepoints$/,
        nested: true,
        attempt: ({ db }) => db.transaction(async () => {}),
      }
    },
  },

  "tx.options": {
    async run(c) {
      for (const isolation of LEVELS) await assertOption(c, { isolation })
      for (const options of OTHER_OPTIONS) await assertOption(c, options)
    },
    refusal: onlyInteractive,
  },

  "tx.settings": {
    async run({ db, dialect, connections }) {
      const sql = READ_SETTING[dialect.name as keyof typeof READ_SETTING]
      const read = async (on: Db): Promise<string | null> => {
        const [found] = await on.executeCompiled(plain(sql))
        // PostgreSQL reads an empty text once the setting was set on the connection.
        return found?.value === null || found?.value === "" ? null : String(found?.value)
      }
      const settings = { [SETTING]: "it's 7" }
      equal(await db.transaction(read, { settings }), "it's 7", "the setting inside")
      const failing = db.transaction(
        async (trx) => {
          await read(trx)
          throw thrownValue()
        },
        { settings },
      )
      await rejection(() => failing, "a transaction whose callback throws")
      const after = await Promise.all(Array.from({ length: connections * 2 }, () => read(db)))
      check(
        after.every((value) => value === null),
        `a call after the transaction read the setting: ${JSON.stringify(after)}`,
      )
    },
    refusal(d) {
      if (interactive(d) && d.can.settings && d.dialect.name !== "sqlite") return undefined
      return {
        feature: /settings|^transactions$/,
        attempt: ({ db }) => db.transaction(async () => {}, { settings: { [SETTING]: "7" } }),
      }
    },
  },

  "tx.closed": {
    async run({ db, calls }) {
      const leaked: { trx?: Db } = {}
      await db.transaction(async (trx) => {
        leaked.trx = trx
      })
      const before = calls()
      const error = await rejection(() => all(leaked.trx!).many(), "a leaked handle")
      isA(error, TransactionClosedError, "a leaked handle")
      equal(calls(), before, "calls that reached the driver")
    },
    refusal: onlyInteractive,
  },

  "stream.all": {
    async run({ db, declared }) {
      await db.insertMany("sumak_conf_rows", rows(STREAMED)).exec()
      equal(await readSome(db, STREAMED + 1), STREAMED, "rows streamed")
      if (declared.stream !== "interleaved" || declared.transactions !== "interactive") return
      await db.transaction(async (trx) => {
        let seen = 0
        for await (const { id } of all(trx).stream({ batchSize: 100 })) {
          equal(id, ++seen, "the streamed row")
          if (seen % 250 !== 0) continue
          const between = trx
            .update("sumak_conf_rows")
            .set({ name: "seen" })
            .where(({ sumak_conf_rows: t }) => t.id.eq(id))
          equal((await between.exec()).affected, 1, "a statement beside the stream")
          equal(await all(trx).limit(1).many(), [{ id: 1 }], "a query beside the stream")
        }
        equal(seen, STREAMED, "rows streamed")
      })
    },
    refusal: ({ can }) => (can.stream === false ? noStream : undefined),
  },

  "stream.break": {
    async run({ db, declared, connections }) {
      await db.insertMany("sumak_conf_rows", rows(STREAMED)).exec()
      for (let round = 0; round <= connections; round++) {
        equal(await readSome(db, 5), 5, "rows read before the break")
        equal(await all(db).limit(1).many(), [{ id: 1 }], "a query after the break")
      }
      const controller = new AbortController()
      const aborted = async () => {
        let seen = 0
        for await (const { id } of all(db).stream({ signal: controller.signal })) {
          equal(id, ++seen, "the streamed row")
          if (seen === 5) controller.abort()
        }
      }
      isA(await rejection(aborted, "an aborted stream"), AbortError, "an aborted stream")
      equal(await all(db).limit(1).many(), [{ id: 1 }], "a query after the aborted stream")
      if (declared.transactions !== "interactive") return
      await db.transaction(async (trx) => {
        equal(await readSome(trx, 5), 5, "rows read before the break")
        await add(trx, STREAMED + 1).exec()
      })
      const last = all(db).where(({ sumak_conf_rows: t }) => t.id.gt(STREAMED))
      equal(await last.many(), [{ id: STREAMED + 1 }], "a row written after the break")
    },
    refusal: ({ can }) => (can.stream === false ? noStream : undefined),
  },

  "batch.atomic": {
    async run({ db }) {
      const results = await db.batch([add(db, 1), add(db, 2), all(db)])
      equal(results[0].affected, 1, "affected by the first statement")
      equal(results[2], [{ id: 1 }, { id: 2 }], "rows of the third statement")
      await assertKind("unique", () => db.batch([add(db, 3), add(db, 1)]))
      equal(await stored(db), [1, 2], "rows after a batch that failed")
    },
    refusal: (d) =>
      canBatch(d)
        ? undefined
        : { feature: /^batch$/, attempt: ({ db }) => db.batch([add(db, 1), add(db, 2)]) },
  },

  "copy.atomic": {
    async run({ db, declared }) {
      const copy = (source: AsyncIterable<ReturnType<typeof row>>, signal?: AbortSignal) =>
        db.copyInto("sumak_conf_rows", source, signal ? { signal } : {})
      const nothing = async (what: string): Promise<void> =>
        equal(await stored(db), [], `rows left by ${what}`)

      const thrown = thrownValue()
      const broken = async function* () {
        yield* rows(COPIED)
        throw thrown
      }
      const error = await rejection(() => copy(broken()), "a source that throws")
      check(error === thrown, "the source's error came back changed", error)
      await nothing("a source that throws")

      const controller = new AbortController()
      const aborted = async function* () {
        yield* rows(COPIED)
        controller.abort()
        await new Promise(() => {})
      }
      const stopped = () => copy(aborted(), controller.signal)
      isA(await rejection(stopped, "an aborted copy"), AbortError, "an aborted copy")
      await nothing("an aborted copy")

      const twice = async function* () {
        yield* rows(COPIED)
        yield row(1)
      }
      await assertKind("unique", () => copy(twice()))
      await nothing("a copy with a row that fails")

      const good = async function* () {
        yield* rows(COPIED)
      }
      const method = declared.copy ? "copy" : "insert"
      equal(await copy(good()), { rows: COPIED, method }, "a copy")
      equal((await stored(db)).length, COPIED, "rows copied")
    },
    refusal: (d) =>
      canBatch(d)
        ? undefined
        : {
            feature: /^batch$/,
            attempt: ({ db }) => db.copyInto("sumak_conf_rows", rows(2)),
          },
  },

  "listen.messages": {
    tables: false,
    async run({ db, driver, connections }) {
      const send = (payload: string) =>
        db.executeCompiledNoRows({ sql: "SELECT pg_notify($1, $2)", params: [CHANNEL, payload] })

      const first = await db.listen(CHANNEL)
      await db.executeCompiledNoRows({
        sql: "SELECT pg_notify($1, 'not for this channel')",
        params: [CHANNEL.toLowerCase()],
      })
      for (const payload of ["one", "it's two", ""]) await send(payload)
      equal(await heard(first, 3), ["one", "it's two", ""], "the messages")
      equal(await heard(first, 1), [], "messages of a listener whose loop was left")

      for (let round = 0; round <= connections; round++) {
        await within(
          ANSWER_MS,
          db.listen(CHANNEL).then(async (l) => l.close()),
          "a listener",
        )
      }

      const gone = AbortSignal.abort()
      isA(await rejection(() => db.listen(CHANNEL, { signal: gone }), "it"), AbortError, "it")
      const controller = new AbortController()
      const { signal } = controller
      const aborted = await db.listen(CHANNEL, { signal })
      const waiting = rejection(() => heard(aborted, 1), "an aborted listener")
      controller.abort()
      isA(await waiting, AbortError, "an aborted listener")
      await send("to nobody")

      if (driver.connection !== "single") {
        // A client that shares one connection may still hand over what was sent to the channel above.
        const lost = await db.listen(`${CHANNEL}_lost`)
        await db.executeCompiledNoRows(plain(TERMINATE))
        await assertKind("connection", () => heard(lost, 1))
        const next = await db.listen(CHANNEL)
        await send("again")
        equal(await heard(next, 1), ["again"], "the messages of a new listener")
      }
      await assertAnswers(db, connections * 2)
    },
    refusal: ({ can }) =>
      can.listen
        ? undefined
        : { feature: /listen|PUBSUB/i, attempt: ({ db }) => db.listen(CHANNEL) },
  },

  "release.once": {
    async run({ db, driver, declared, connections }) {
      const ways: Record<string, () => Promise<unknown>> = {
        "a failed statement": () =>
          rejection(() => db.executeCompiled(plain("SELECT nothing FROM sumak_conf_none")), "it"),
      }
      if (declared.transactions === "interactive") {
        ways["a transaction that commits"] = () => db.transaction((trx) => all(trx).many())
        ways["a transaction that rolls back"] = () =>
          rejection(
            () =>
              db.transaction(async (trx) => {
                await add(trx, 99).exec()
                throw thrownValue()
              }),
            "it",
          )
      }
      if (declared.stream !== false) {
        await db.insertInto("sumak_conf_rows").values(rows(10)).exec()
        ways["a stream left by a break"] = () => readSome(db, 1, 2)
      }
      if (canPin(driver)) ways["a pinned connection"] = () => db.connection((on) => all(on).many())
      for (const [name, use] of Object.entries(ways)) {
        for (let i = 0; i <= connections; i++) await within(ANSWER_MS, use(), name)
        await assertAnswers(db, connections * 2)
      }
    },
  },
}

/** The cases for a driver that declares `can`, each of them or what replaces it. */
export function contractCases(dialect: Dialect, can: DriverCapabilities): ContractCase[] {
  return Object.entries(CASES).map(([name, { run, tables, refusal }]) => {
    const refused = refusal?.({ dialect, can })
    if (refused === undefined) return { name, tables: tables !== false, run }
    return {
      name: `${name}.refused`,
      tables: refused.nested === true,
      run: (c) => assertRefused(c, refused),
    }
  })
}
