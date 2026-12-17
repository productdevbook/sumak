import type { PGlite } from "@electric-sql/pglite"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { UnexpectedRowCountError } from "../../src/driver/execute.ts"
import { multiTenant, softDelete } from "../../src/plugin/factories.ts"
import { dialects, makeWrite } from "../query/write-fixture.ts"
import { pgliteDriver } from "./pglite-driver.ts"
import { sharedPglite } from "./shared-pglite.ts"

let pg: PGlite

const SCHEMA = `
  CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE,
    age INT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    active BOOLEAN NOT NULL DEFAULT TRUE,
    tenant_id INT NOT NULL,
    deleted_at TIMESTAMP,
    created_at TIMESTAMP,
    updated_at TIMESTAMP,
    version INT
  );
  CREATE TABLE posts (
    id SERIAL PRIMARY KEY,
    user_id INT NOT NULL,
    title TEXT NOT NULL,
    views INT NOT NULL DEFAULT 0
  );
  CREATE TABLE staging (email TEXT NOT NULL, name TEXT NOT NULL, age INT NOT NULL);
  CREATE TABLE notes (id SERIAL PRIMARY KEY, body TEXT DEFAULT 'empty');
  CREATE TABLE ledger (
    id SERIAL PRIMARY KEY,
    price INT NOT NULL,
    qty INT NOT NULL,
    total INT GENERATED ALWAYS AS (price * qty) STORED
  );
`

beforeAll(async () => {
  pg = await sharedPglite()
})

afterAll(async () => {
  await pg?.close()
})

beforeEach(async () => {
  pg = await sharedPglite()
  await pg.exec(SCHEMA)
})

function setup(plugins = [] as Parameters<typeof makeWrite>[1]) {
  return makeWrite(dialects.pg, plugins, pgliteDriver(pg))
}

const ann = { name: "Ann", email: "ann@x.io", age: 30, tenant_id: 1 }
const bob = { name: "Bob", email: "bob@x.io", age: 41, tenant_id: 1 }

describe("INSERT against PostgreSQL", () => {
  it("exec reports the rows written, one row or many", async () => {
    const { w } = setup()
    expect((await w.insertInto("users").values(ann).exec()).affected).toBe(1)
    expect(
      (
        await w
          .insertInto("users")
          .values([bob, { ...bob, email: "b2@x.io" }])
          .exec()
      ).affected,
    ).toBe(2)
  })

  it("rows that omit different optional columns get DEFAULT", async () => {
    const { w, q } = setup()
    await w
      .insertInto("users")
      .values([
        { ...ann, role: "admin" },
        { ...bob, active: false },
      ])
      .exec()
    const rows = await q.selectFrom("users").select("name", "role", "active").orderBy("name").many()
    expect(rows).toEqual([
      { name: "Ann", role: "admin", active: true },
      { name: "Bob", role: "member", active: false },
    ])
  })

  it("many returns every returned row, one the single row, first the first or null", async () => {
    const { w } = setup()
    const rows = await w.insertInto("users").values([ann, bob]).returning("id", "name").many()
    expect(rows.map((r) => r.name)).toEqual(["Ann", "Bob"])
    expect(typeof rows[0]!.id).toBe("number")

    const one = await w
      .insertInto("users")
      .values({ ...ann, email: "other@x.io" })
      .returning(({ users }) => ({ ident: users.id }))
      .one()
    expect(typeof one.ident).toBe("number")

    const first = await w
      .insertInto("users")
      .values({ ...ann, email: "third@x.io" })
      .returningAll()
      .first()
    expect(first?.email).toBe("third@x.io")
    expect(first?.role).toBe("member")
  })

  it("one throws when it does not get exactly one row", async () => {
    const { w } = setup()
    await expect(
      w.insertInto("users").values([ann, bob]).returning("id").one(),
    ).rejects.toBeInstanceOf(UnexpectedRowCountError)
  })

  it("a value expression is sent as SQL, not bound", async () => {
    const { w, q } = setup()
    const { sql } = await import("../../src/builder/sql.ts")
    const { expr } = await import("../../src/query/expression.ts")
    await w
      .insertInto("users")
      .values({ ...ann, created_at: expr(sql`CURRENT_TIMESTAMP`) })
      .exec()
    const row = await q.selectFrom("users").select("created_at").one()
    expect(row.created_at).toBeInstanceOf(Date)
  })

  it("defaultValues inserts a row of defaults", async () => {
    const { w, q } = setup()
    await w.insertInto("notes").defaultValues().exec()
    expect(await q.selectFrom("notes").select("body").one()).toEqual({ body: "empty" })
  })

  it("fromSelect copies rows, reordered to the column list", async () => {
    const { w, q } = setup()
    await pg.exec(`INSERT INTO staging VALUES ('s1@x.io', 'Sam', 20), ('s2@x.io', 'Sue', 17)`)
    const { val } = await import("../../src/query/expression.ts")
    const result = await w
      .insertInto("users")
      .fromSelect(
        ["name", "age", "tenant_id"],
        q
          .selectFrom("staging")
          .where(({ staging }) => staging.age.gte(18))
          .select({ tenant_id: val(9) })
          .select("age", "name"),
      )
      .exec()
    expect(result.affected).toBe(1)
    expect(await q.selectFrom("users").select("name", "age", "tenant_id").one()).toEqual({
      name: "Sam",
      age: 20,
      tenant_id: 9,
    })
  })

  it("onConflict doNothing keeps the existing row", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values(ann).exec()
    const result = await w
      .insertInto("users")
      .values({ ...ann, name: "Other" })
      .onConflict(["email"])
      .doNothing()
      .exec()
    expect(result.affected).toBe(0)
    expect(await q.selectFrom("users").select("name").one()).toEqual({ name: "Ann" })
  })

  it("onConflict doUpdate reads excluded and the current row", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values(ann).exec()
    const row = await w
      .insertInto("users")
      .values({ ...ann, name: "Anna", age: 1 })
      .onConflict(["email"])
      .doUpdate(({ users, excluded }) => ({ name: excluded.name, age: users.age.add(1) }))
      .returning("name", "age")
      .one()
    expect(row).toEqual({ name: "Anna", age: 31 })
    expect((await q.selectFrom("users").selectAll().many()).length).toBe(1)
  })

  it("onConflict doUpdate with a where leaves the row alone when it is false", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values(ann).exec()
    const rows = await w
      .insertInto("users")
      .values({ ...ann, name: "Anna", age: 1 })
      .onConflict(["email"])
      .doUpdate(
        ({ excluded }) => ({ name: excluded.name }),
        ({ users, excluded }) => users.age.lt(excluded.age),
      )
      .returning("name")
      .many()
    expect(rows).toEqual([])
    expect(await q.selectFrom("users").select("name").one()).toEqual({ name: "Ann" })
  })

  it("onConflict on a constraint name", async () => {
    const { w } = setup()
    await w.insertInto("users").values(ann).exec()
    const result = await w
      .insertInto("users")
      .values(ann)
      .onConflict({ constraint: "users_email_key" })
      .doNothing()
      .exec()
    expect(result.affected).toBe(0)
  })

  it("a generated column is filled by the database", async () => {
    const { w } = setup()
    const row = await w.insertInto("ledger").values({ price: 2, qty: 3 }).returningAll().one()
    expect(row.total).toBe(6)
  })
})

describe("UPDATE against PostgreSQL", () => {
  it("exec, many, one and first", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values([ann, bob]).exec()

    const result = await w
      .update("users")
      .set({ role: "admin" })
      .where(({ users }) => users.age.gt(35))
      .exec()
    expect(result.affected).toBe(1)

    const many = await w
      .update("users")
      .set(({ users }) => ({ age: users.age.add(1) }))
      .allRows()
      .returning("name", "age")
      .many()
    expect(many.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "Ann", age: 31 },
      { name: "Bob", age: 42 },
    ])

    const one = await w
      .update("users")
      .set({ name: "Bea" })
      .where(({ users }) => users.email.eq("bob@x.io"))
      .returning("name")
      .one()
    expect(one).toEqual({ name: "Bea" })

    const none = await w
      .update("users")
      .set({ name: "x" })
      .where(({ users }) => users.id.eq(-1))
      .returning("id")
      .first()
    expect(none).toBeNull()
    expect(
      await q
        .selectFrom("users")
        .select("role")
        .where(({ users }) => users.email.eq("bob@x.io"))
        .one(),
    ).toEqual({ role: "admin" })
  })

  it("from reads another table", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values(ann).exec()
    const { id } = await q.selectFrom("users").select("id").one()
    await w.insertInto("posts").values({ user_id: id, title: "Hello" }).exec()
    const row = await w
      .update("users")
      .from("posts", "p")
      .set(({ p }) => ({ name: p.title }))
      .where(({ users, p }) => p.user_id.eq(users.id))
      .returning("name")
      .one()
    expect(row).toEqual({ name: "Hello" })
  })

  it("without a where it refuses, allRows opts in", async () => {
    const { w } = setup()
    expect(() => w.update("users").set({ role: "x" }).toSQL()).toThrow("WHERE")
    await expect(w.update("users").set({ role: "x" }).allRows().exec()).resolves.toEqual({
      affected: 0,
    })
  })
})

describe("DELETE against PostgreSQL", () => {
  it("exec, returning many, one and first", async () => {
    const { w, q } = setup()
    await w
      .insertInto("users")
      .values([ann, bob, { ...bob, email: "c@x.io" }])
      .exec()

    expect(
      (
        await w
          .deleteFrom("users")
          .where(({ users }) => users.email.eq("c@x.io"))
          .exec()
      ).affected,
    ).toBe(1)

    const one = await w
      .deleteFrom("users")
      .where(({ users }) => users.email.eq("bob@x.io"))
      .returning("name")
      .one()
    expect(one).toEqual({ name: "Bob" })

    const first = await w
      .deleteFrom("users")
      .where(({ users }) => users.id.eq(-1))
      .returningAll()
      .first()
    expect(first).toBeNull()

    const many = await w.deleteFrom("users").allRows().returning("name").many()
    expect(many).toEqual([{ name: "Ann" }])
    expect(await q.selectFrom("users").select("id").many()).toEqual([])
  })

  it("using joins another table", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values([ann, bob]).exec()
    const ids = await q.selectFrom("users").select("id", "name").orderBy("name").many()
    await w.insertInto("posts").values({ user_id: ids[0]!.id, title: "t" }).exec()
    const deleted = await w
      .deleteFrom("users")
      .using("posts", "p")
      .where(({ users, p }) => p.user_id.eq(users.id))
      .returning("name")
      .many()
    expect(deleted).toEqual([{ name: "Ann" }])
  })
})

describe("MERGE against PostgreSQL", () => {
  it("updates matched rows, inserts the rest, and returns the target rows", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values(ann).exec()
    await pg.exec(`INSERT INTO staging VALUES ('ann@x.io', 'Anna', 31), ('new@x.io', 'Nia', 22)`)
    const result = await w
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
      .whenMatched()
      .update(({ s }) => ({ name: s.name, age: s.age }))
      .whenNotMatched()
      .insert(({ s }) => ({ name: s.name, email: s.email, age: s.age, tenant_id: 1 }))
      .exec()
    expect(result.affected).toBe(2)
    expect(await q.selectFrom("users").select("name", "age").orderBy("name").many()).toEqual([
      { name: "Anna", age: 31 },
      { name: "Nia", age: 22 },
    ])
  })

  it("matched delete, not matched by source, a condition and returning", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values([ann, bob]).exec()
    await pg.exec(`INSERT INTO staging VALUES ('ann@x.io', 'Anna', 31)`)
    const rows = await w
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
      .whenMatched(({ s }) => s.age.gt(30))
      .delete()
      .whenNotMatchedBySource()
      .update({ active: false })
      .returning(({ users }) => ({ who: users.name, active: users.active }))
      .many()
    expect(rows.sort((a, b) => a.who.localeCompare(b.who))).toEqual([
      { who: "Ann", active: true },
      { who: "Bob", active: false },
    ])
    expect(await q.selectFrom("users").select("name").many()).toEqual([{ name: "Bob" }])
  })

  it("a derived table as the source", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values(ann).exec()
    await pg.exec(`INSERT INTO staging VALUES ('ann@x.io', 'Anna', 31), ('x@x.io', 'Xed', 5)`)
    const derived = q
      .selectFrom("staging")
      .where(({ staging }) => staging.age.gt(18))
      .select("email", "name")
      .as("d")
    await w
      .mergeInto("users")
      .using(derived, ({ users, d }) => d.email.eq(users.email))
      .whenMatched()
      .update(({ d }) => ({ name: d.name }))
      .exec()
    expect(await q.selectFrom("users").select("name").one()).toEqual({ name: "Anna" })
  })
})

describe("soft delete against PostgreSQL", () => {
  it("softDelete marks live rows once, restore brings them back", async () => {
    const { w, q } = setup([softDelete({ tables: ["users"] })])
    await w.insertInto("users").values([ann, bob]).exec()

    const marked = await w
      .softDelete("users")
      .where(({ users }) => users.email.eq("ann@x.io"))
      .returning("name")
      .many()
    expect(marked).toEqual([{ name: "Ann" }])

    const again = await w
      .softDelete("users")
      .where(({ users }) => users.email.eq("ann@x.io"))
      .exec()
    expect(again.affected).toBe(0)

    expect(await q.selectFrom("users").select("name").many()).toEqual([{ name: "Bob" }])
    expect(await q.selectFrom("users").onlyDeleted().select("name").many()).toEqual([
      { name: "Ann" },
    ])

    const restored = await w
      .restore("users")
      .where(({ users }) => users.email.eq("ann@x.io"))
      .returning("name")
      .one()
    expect(restored).toEqual({ name: "Ann" })
    expect((await q.selectFrom("users").select("name").many()).length).toBe(2)
  })

  it("an UPDATE skips deleted rows unless includeDeleted", async () => {
    const { w } = setup([softDelete({ tables: ["users"] })])
    await w.insertInto("users").values(ann).exec()
    await w
      .softDelete("users")
      .where(({ users }) => users.id.gt(0))
      .exec()
    const skipped = await w.update("users").set({ role: "x" }).allRows().exec()
    expect(skipped.affected).toBe(0)
    const included = await w.update("users").set({ role: "x" }).allRows().includeDeleted().exec()
    expect(included.affected).toBe(1)
  })
})

describe("RETURNING over tables that share a column name", () => {
  async function seed() {
    const ctx = setup()
    await ctx.w.insertInto("users").values([ann, bob]).exec()
    const ids = await ctx.q.selectFrom("users").select("id", "name").orderBy("name").many()
    await ctx.w
      .insertInto("posts")
      .values([{ user_id: ids[0]!.id, title: "Hello" }])
      .exec()
    return { ...ctx, ids }
  }

  it("UPDATE ... FROM returns id of the target and title of the joined table", async () => {
    const { w, ids } = await seed()
    const rows = await w
      .update("users")
      .from("posts", "p")
      .set({ role: "author" })
      .where(({ users, p }) => p.user_id.eq(users.id))
      .returning(({ users, p }) => ({ userId: users.id, postId: p.id, title: p.title }))
      .many()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.userId).toBe(ids[0]!.id)
    expect(rows[0]!.title).toBe("Hello")
    expect(typeof rows[0]!.postId).toBe("number")
  })

  it("UPDATE ... FROM with the string form and returningAll", async () => {
    const { w } = await seed()
    const named = await w
      .update("users")
      .from("posts", "p")
      .set({ role: "author" })
      .where(({ users, p }) => p.user_id.eq(users.id))
      .returning("name", "role")
      .one()
    expect(named).toEqual({ name: "Ann", role: "author" })

    const all = await w
      .update("users")
      .from("posts", "p")
      .set({ role: "again" })
      .where(({ users, p }) => p.user_id.eq(users.id))
      .returningAll()
      .one()
    expect(all.role).toBe("again")
    expect(Object.keys(all)).not.toContain("title")
  })

  it("DELETE ... USING returns id of the target and title of the joined table", async () => {
    const { w, q, ids } = await seed()
    const row = await w
      .deleteFrom("users")
      .using("posts", "p")
      .where(({ users, p }) => p.user_id.eq(users.id))
      .returning(({ users, p }) => ({ userId: users.id, postId: p.id, title: p.title }))
      .one()
    expect(row.userId).toBe(ids[0]!.id)
    expect(row.title).toBe("Hello")
    expect(await q.selectFrom("users").select("name").many()).toEqual([{ name: "Bob" }])
  })

  it("MERGE returns target and source columns, and a target column by name", async () => {
    const { w } = await seed()
    await pg.exec(`INSERT INTO staging VALUES ('ann@x.io', 'Anna', 31)`)
    const rows = await w
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
      .whenMatched()
      .update(({ s }) => ({ name: s.name }))
      .returning(({ users, s }) => ({ id: users.id, was: s.name, next: users.age.add(1) }))
      .many()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ was: "Anna", next: 31 })

    const byName = await w
      .mergeInto("users")
      .using("staging", "s", ({ users, s }) => s.email.eq(users.email))
      .whenMatched()
      .update({ age: 50 })
      .returning("id", "role")
      .one()
    expect(byName.role).toBe("member")
  })
})

describe("plugins around writes", () => {
  it("multiTenant scopes an update and a delete to the tenant", async () => {
    const { w, q } = setup([multiTenant({ tables: ["users"], tenantId: 1 })])
    await pg.exec(
      `INSERT INTO users (name, email, age, tenant_id) VALUES ('Ann', 'a@x.io', 1, 1), ('Zed', 'z@x.io', 1, 2)`,
    )
    expect((await w.update("users").set({ role: "x" }).allRows().exec()).affected).toBe(1)
    expect((await w.deleteFrom("users").allRows().exec()).affected).toBe(1)
    const { rows } = await pg.query("SELECT name FROM users")
    expect(rows).toEqual([{ name: "Zed" }])
    expect(await q.selectFrom("users").select("name").many()).toEqual([])
  })
})

describe("SELECT against PostgreSQL", () => {
  it("many, one, first and exec through the executor", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values([ann, bob]).exec()

    const many = await q.selectFrom("users").select("name").orderBy("name").many()
    expect(many).toEqual([{ name: "Ann" }, { name: "Bob" }])

    const one = await q
      .selectFrom("users")
      .select("name", "email")
      .where(({ users }) => users.id.eq(many.length))
      .one()
    expect(one.name).toBe("Bob")

    const first = await q
      .selectFrom("users")
      .select("name")
      .where(({ users }) => users.age.gt(100))
      .first()
    expect(first).toBeNull()

    await expect(q.selectFrom("users").select("name").one()).rejects.toBeInstanceOf(
      UnexpectedRowCountError,
    )
  })

  it("joins and aggregates run", async () => {
    const { w, q } = setup()
    await w.insertInto("users").values([ann, bob]).exec()
    const ids = await q.selectFrom("users").select("id", "name").orderBy("name").many()
    await w
      .insertInto("posts")
      .values([
        { user_id: ids[0]!.id, title: "a" },
        { user_id: ids[0]!.id, title: "b" },
      ])
      .exec()
    const rows = await q
      .selectFrom("users")
      .leftJoin("posts", ({ users, posts }) => posts.user_id.eq(users.id))
      .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
      .orderBy("name")
      .many()
    expect(rows.map((r) => [r.name, r.title]).sort()).toEqual([
      ["Ann", "a"],
      ["Ann", "b"],
      ["Bob", null],
    ])
  })
})
