import { describe, expectTypeOf, it } from "vitest"

import type { AmbiguousName, UniqueName } from "../../src/query/scope.ts"

interface Users {
  id: number
  name: string
}
interface Posts {
  id: number
  title: string
}
interface Tags {
  title: string
  color: string
}

describe("the column names of a query", () => {
  it("are all unique with one table", () => {
    expectTypeOf<AmbiguousName<{ users: Users }>>().toEqualTypeOf<never>()
    expectTypeOf<UniqueName<{ users: Users }>>().toEqualTypeOf<"id" | "name">()
  })

  it("are ambiguous when more than one table has them", () => {
    type Two = { users: Users; posts: Posts }
    expectTypeOf<AmbiguousName<Two>>().toEqualTypeOf<"id">()
    expectTypeOf<UniqueName<Two>>().toEqualTypeOf<"name" | "title">()
    type Three = Two & { tags: Tags }
    expectTypeOf<AmbiguousName<Three>>().toEqualTypeOf<"id" | "title">()
    expectTypeOf<UniqueName<Three>>().toEqualTypeOf<"name" | "color">()
  })

  it("are ambiguous for every column of a table joined to itself", () => {
    expectTypeOf<AmbiguousName<{ a: Users; b: Users }>>().toEqualTypeOf<"id" | "name">()
  })

  it("are none without a common column or without a table", () => {
    expectTypeOf<AmbiguousName<{ users: Users; tags: Tags }>>().toEqualTypeOf<never>()
    expectTypeOf<AmbiguousName<{}>>().toEqualTypeOf<never>()
  })
})
