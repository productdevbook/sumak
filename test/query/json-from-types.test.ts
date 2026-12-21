import { describe, expectTypeOf, it } from "vitest"

import type { Expression } from "../../src/index.ts"
import { jsonArrayFrom, jsonObjectFrom } from "../../src/index.ts"
import { dbFor } from "./json-from-cases.ts"

const db = dbFor("pg")
const files = db.selectFrom("files").select("id", "size", "meta", "raw")

interface File {
  id: bigint
  size: string | null
  meta: { a: number } | null
  raw: Uint8Array | null
}

describe("the types of nested rows", () => {
  it("is an array of the row, or the row or null", () => {
    expectTypeOf(jsonArrayFrom(files)).toEqualTypeOf<Expression<File[]>>()
    expectTypeOf(jsonObjectFrom(files)).toEqualTypeOf<Expression<File | null>>()
  })

  it("reaches the row of the statement", () => {
    const query = db.selectFrom("users").select(({ users }) => ({
      id: users.id,
      files: jsonArrayFrom(files),
      first: jsonObjectFrom(db.selectFrom("posts").select("title")),
    }))
    expectTypeOf(query.many).returns.resolves.toEqualTypeOf<
      { id: number; files: File[]; first: { title: string } | null }[]
    >()
  })
})
