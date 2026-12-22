import { describe, expectTypeOf, it } from "vitest"

import type {
  InsertColumns,
  InsertRow,
  UpdateRow,
  Val,
  WithSystemOverride,
} from "../../src/query/write.ts"
import type { ColumnType, InferInsertModel } from "../../src/schema/types.ts"

type Flat<T> = { [K in keyof T]: T[K] }

interface Users {
  readonly id: ColumnType<number, number | undefined>
  name: ColumnType<string>
  readonly slug: ColumnType<string, string, never>
  total: ColumnType<number, never, never>
}
interface Posts {
  id: ColumnType<number, number | undefined>
  title: ColumnType<string>
}

describe("the rows a write takes", () => {
  it("are mapped from the columns, so a modifier of a column stays on its key", () => {
    expectTypeOf<Flat<InsertRow<Users>>>().toEqualTypeOf<{
      readonly id?: Val<number>
      name: Val<string>
      readonly slug: Val<string>
    }>()
    expectTypeOf<Flat<UpdateRow<Users>>>().toEqualTypeOf<{
      readonly id?: Val<number>
      name?: Val<string>
    }>()
  })

  it("name the insertable columns", () => {
    expectTypeOf<InsertColumns<Users>>().toEqualTypeOf<"id" | "name" | "slug">()
    expectTypeOf<InsertColumns<{ total: Users["total"] }>>().toEqualTypeOf<never>()
  })

  it("of one table out of two have only the columns both have", () => {
    expectTypeOf<keyof InsertRow<Users | Posts>>().toEqualTypeOf<"id">()
    expectTypeOf<keyof UpdateRow<Users | Posts>>().toEqualTypeOf<"id">()
  })

  it("take an identity column with overridingSystemValue()", () => {
    interface Db {
      items: {
        id: ColumnType<number, never, never> & { readonly __always: true }
        name: ColumnType<string>
      }
    }
    expectTypeOf<keyof InsertRow<Db["items"]>>().toEqualTypeOf<"name">()
    expectTypeOf<Flat<InsertRow<WithSystemOverride<Db, "items">["items"]>>>().toEqualTypeOf<{
      id?: Val<number>
      name: Val<string>
    }>()
  })
})

describe("InferInsertModel", () => {
  it("asks for a column without a default, leaves out a generated one, and makes the rest optional", () => {
    type Model = InferInsertModel<Users>
    expectTypeOf<keyof Model>().toEqualTypeOf<"id" | "name" | "slug">()
    expectTypeOf<{} extends Pick<Model, "id"> ? true : false>().toEqualTypeOf<true>()
    expectTypeOf<{} extends Pick<Model, "name"> ? true : false>().toEqualTypeOf<false>()
  })
})
