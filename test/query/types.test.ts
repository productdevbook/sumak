import { describe, expect, expectTypeOf, it } from "vitest"

import { count } from "../../src/builder/aggregate.ts"
import type { Expression } from "../../src/query/expression.ts"
import { expr, scalar } from "../../src/query/expression.ts"
import type { RowOf } from "../../src/query/select.ts"
import { dialects, makeRoot } from "./fixture.ts"

const q = makeRoot(dialects.pg)

function typeOnly(_check: () => void): void {}

describe("output rows", () => {
  it("starts empty and holds exactly what was selected", () => {
    const query = q.selectFrom("users").select("id", "name")
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ id: number; name: string }>()
    expectTypeOf<RowOf<ReturnType<typeof q.selectFrom<"users">>>>().toEqualTypeOf<{}>()
  })

  it("nullable columns are nullable", () => {
    const query = q.selectFrom("users").select("email", "managerId")
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{
      email: string | null
      managerId: number | null
    }>()
  })

  it("an aggregate alias row holds only the alias", () => {
    const query = q.selectFrom("users").select({ n: count() })
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ n: number }>()
  })

  it("repeated select() adds", () => {
    const query = q
      .selectFrom("users")
      .select("id")
      .select("name")
      .select(({ users }) => ({ older: users.age.add(1) }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{
      id: number
      name: string
      older: number
    }>()
  })

  it("selectAll() is every column of the table in scope", () => {
    const query = q.selectFrom("tags").selectAll()
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ postId: number; label: string }>()
  })

  it("selectAll(table) is that table only", () => {
    const query = q
      .selectFrom("users")
      .innerJoin("tags", ({ users, tags }) => tags.postId.eq(users.id))
      .selectAll("tags")
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ postId: number; label: string }>()
  })

  it("aliased expression objects keep each expression's type", () => {
    const query = q.selectFrom("users").select(({ users }) => ({
      email: users.email,
      lower: users.name.cast<string>("text"),
      text: users.email.text("k"),
      ok: users.age.gt(1),
    }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{
      email: string | null
      lower: string
      text: string | null
      ok: boolean
    }>()
  })

  it("as() builds an aliased item", () => {
    const query = q.selectFrom("users").select(expr(count()).as("n"))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ n: number }>()
  })
})

describe("joins and nullability", () => {
  it("left join makes the joined table nullable", () => {
    const query = q
      .selectFrom("users")
      .leftJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ name: string; title: string | null }>()
  })

  it("right join makes the tables already in scope nullable", () => {
    const query = q
      .selectFrom("users")
      .rightJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ name: string | null; title: string }>()
  })

  it("full join makes both sides nullable", () => {
    const query = q
      .selectFrom("users")
      .fullJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      .select(({ users, posts }) => ({ name: users.name, title: posts.title }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{
      name: string | null
      title: string | null
    }>()
  })

  it("inside the ON callback the joined table is not nullable", () => {
    q.selectFrom("users").leftJoin("posts", ({ posts }) => {
      expectTypeOf(posts.title).toEqualTypeOf<Expression<string>>()
      return posts.title.like("a%")
    })
  })

  it("a self-join names each side", () => {
    const query = q
      .selectFrom("users")
      .leftJoin("users", "boss", ({ users, boss }) => users.managerId.eq(boss.id))
      .select(({ users, boss }) => ({ name: users.name, bossName: boss.name }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ name: string; bossName: string | null }>()
  })

  it("a table alias replaces the table name in scope", () => {
    typeOnly(() => {
      q.selectFrom("users", "u").where(({ u }) => u.id.eq(1))
      // @ts-expect-error the table is called u now
      q.selectFrom("users", "u").where(({ users }) => users.id.eq(1))
    })
  })

  it("a name is selectable by string only when one table has it", () => {
    const joined = q
      .selectFrom("users")
      .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
    joined.select("name", "title")
    // @ts-expect-error both users and posts have an id
    joined.select("id")
    joined.select(({ users, posts }) => ({ id: users.id, postId: posts.id }))
  })

  it("a CTE is a typed table", () => {
    const query = q
      .selectFrom("users")
      .with("busy", q.selectFrom("posts").select("userId", "views"))
      .innerJoin("busy", ({ users, busy }) => busy.userId.eq(users.id))
      .select(({ busy }) => ({ views: busy.views }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ views: number }>()
  })

  it("a derived table is a typed source", () => {
    const sub = q.selectFrom("posts").select("userId", "views").as("p")
    const query = q.selectFrom(sub).select("views")
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ views: number }>()
  })

  it("a lateral source sees the outer tables and is nullable on a left join", () => {
    const query = q
      .selectFrom("users")
      .leftJoinLateral(
        ({ users }) =>
          q
            .selectFrom("posts")
            .select("title")
            .where(({ posts }) => posts.userId.eq(users.id))
            .as("latest"),
        ({ latest }) => latest.title.isNull(),
      )
      .select(({ latest }) => ({ title: latest.title }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ title: string | null }>()
  })

  it("a scalar subquery is nullable", () => {
    const query = q.selectFrom("users").select(({ users }) => ({
      n: scalar(
        q
          .selectFrom("posts")
          .select({ n: count() })
          .where(({ posts }) => posts.userId.eq(users.id)),
      ),
    }))
    expectTypeOf<RowOf<typeof query>>().toEqualTypeOf<{ n: number | null }>()
  })
})

describe("mistakes the types stop", () => {
  it("a column that does not exist", () => {
    typeOnly(() => {
      // @ts-expect-error no such column
      q.selectFrom("users").select("nope")
      // @ts-expect-error no such column
      q.selectFrom("users").where(({ users }) => users.nope.eq(1))
    })
  })

  it("a value of the wrong type", () => {
    typeOnly(() => {
      // @ts-expect-error age is a number
      q.selectFrom("users").where(({ users }) => users.age.eq("old"))
      // @ts-expect-error id is a number
      q.selectFrom("users").where(({ users }) => users.id.in(["a"]))
      // @ts-expect-error like needs a string column
      q.selectFrom("users").where(({ users }) => users.age.like("1%"))
    })
  })

  it("a table that is not in scope", () => {
    typeOnly(() => {
      // @ts-expect-error posts is not joined yet
      q.selectFrom("users").where(({ posts }) => posts.id.eq(1))
      // @ts-expect-error tags is not joined: the ON callback sees users and posts only
      q.selectFrom("users").innerJoin("posts", ({ users, tags }) => tags.postId.eq(users.id))
    })
  })

  it("a join ON callback sees the table being joined", () => {
    q.selectFrom("users").innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
  })

  it("a table already in scope needs an alias", () => {
    typeOnly(() => {
      // @ts-expect-error users is already in scope
      q.selectFrom("users").innerJoin("users", ({ users }) => users.id.eq(1))
    })
  })

  it("a table that does not exist", () => {
    typeOnly(() => {
      // @ts-expect-error no such table
      q.selectFrom("nope")
      // @ts-expect-error no such table
      q.selectFrom("users").innerJoin("nope", () => expr(count()).gt(1))
    })
  })

  it("comparing with a literal null points at isNull()", () => {
    typeOnly(() => {
      // @ts-expect-error use isNull()
      q.selectFrom("users").where(({ users }) => users.email.eq(null))
      // @ts-expect-error use isNull()
      q.selectFrom("users").where(({ users }) => users.age.neq(null))
      q.selectFrom("users").where(({ users }) => users.email.isNull())
    })
  })

  it("operands that differ only in nullability compare", () => {
    q.selectFrom("users").where(({ users }) => users.id.eq(users.managerId))
    q.selectFrom("users").where(({ users }) => users.managerId.eq(users.id))
    q.selectFrom("users").where(({ users }) => users.managerId.eq(5))
    q.selectFrom("users").where(({ users }) => users.managerId.between(1, 9))
    q.selectFrom("users").where(({ users }) => users.age.add(users.managerId).gt(3))
  })

  it("an ordering name that is not a column or output name", () => {
    typeOnly(() => {
      q.selectFrom("users").select({ n: count() }).orderBy("n")
      // @ts-expect-error neither a column nor an output name
      q.selectFrom("users").select({ n: count() }).orderBy("zzz")
    })
  })

  it("an ambiguous name in group by", () => {
    typeOnly(() => {
      const joined = q
        .selectFrom("users")
        .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))
      // @ts-expect-error id is in both tables
      joined.groupBy("id")
      joined.groupBy("name")
    })
  })

  it("set operations need the same columns", () => {
    typeOnly(() => {
      const ids = q.selectFrom("users").select("id")
      ids.union(q.selectFrom("posts").select("id"))
      // @ts-expect-error different column
      ids.union(q.selectFrom("users").select("name"))
      // @ts-expect-error different type
      ids.union(q.selectFrom("users").select("email"))
    })
  })

  it("a lock of a table that is not in scope", () => {
    typeOnly(() => {
      // @ts-expect-error posts is not in scope
      q.selectFrom("users").lock({ mode: "update", of: ["posts"] })
    })
  })
})

describe("selectAll() with a clashing column", () => {
  const joined = q
    .selectFrom("users")
    .innerJoin("posts", ({ users, posts }) => posts.userId.eq(users.id))

  it("is a type error naming the column", () => {
    // @ts-expect-error the column "id" would come back twice
    joined.selectAll()
    joined.selectAll("posts")
  })

  it("is fine when the names do not clash", () => {
    const query = q
      .selectFrom("users")
      .innerJoin("tags", ({ users, tags }) => tags.postId.eq(users.id))
      .select("name")
    expect(query).toBeDefined()
  })
})
