import { describe, expectTypeOf, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import type { Driver } from "../../src/driver/types.ts"
import { withReplicas } from "../../src/index.ts"
import type { QueryEvent, QueryTarget, ReadReplica, ReplicatedSumak } from "../../src/index.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { serial, text } from "../../src/schema/index.ts"
import { sumak } from "../../src/sumak.ts"

const schema = defineSchema({
  tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
})
const plain = sumak({ dialect: pgDialect(), schema })
type Replica = ReadReplica<typeof schema, "pg">

describe("the type of a replica", () => {
  it("has reading members only", () => {
    expectTypeOf<keyof Replica>().toEqualTypeOf<
      | "selectFrom"
      | "select"
      | "tableSample"
      | "count"
      | "toCountSQL"
      | "with"
      | "withRecursive"
      | "fn"
      | "values"
      | "graphTable"
      | "prepared"
      | "target"
    >()
  })

  it("comes with withReplicas() only", () => {
    expectTypeOf<"replica">().not.toExtend<keyof typeof plain>()
    expectTypeOf(withReplicas<typeof schema, "pg">).returns.toEqualTypeOf<
      ReplicatedSumak<typeof schema, "pg">
    >()
    expectTypeOf<ReplicatedSumak<typeof schema, "pg">["replica"]>().toEqualTypeOf<Replica>()
    expectTypeOf(withReplicas).parameter(1).toEqualTypeOf<readonly Driver[]>()
  })

  it("stays on what use(), withSchema() and withContext() return, and not on a transaction", () => {
    type Db = ReplicatedSumak<typeof schema, "pg">
    expectTypeOf<ReturnType<Db["use"]>>().toEqualTypeOf<Db>()
    expectTypeOf<ReturnType<Db["withSchema"]>>().toEqualTypeOf<Db>()
    expectTypeOf<ReturnType<Db["withContext"]>>().toEqualTypeOf<Db>()
    type Trx = Parameters<Parameters<Db["transaction"]>[0]>[0]
    expectTypeOf<"replica">().not.toExtend<keyof Trx>()
  })

  it("reads typed rows", () => {
    const rows = (replica: Replica) => replica.selectFrom("users").select("id", "name").many()
    expectTypeOf(rows).returns.resolves.toEqualTypeOf<{ id: number; name: string }[]>()
  })

  it("an event names one of the targets", () => {
    expectTypeOf<QueryEvent["target"]>().toEqualTypeOf<QueryTarget | undefined>()
    expectTypeOf<"replica:3">().toExtend<QueryTarget>()
  })
})
