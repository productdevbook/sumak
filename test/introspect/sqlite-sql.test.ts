import { describe, expect, it } from "vitest"

import {
  expressionSignature,
  generatedExpression,
  indexSignature,
  indexTerms,
  namedKeys,
} from "../../src/introspect/sqlite-sql.ts"

describe("SQLite CREATE text", () => {
  it("finds the expression of a generated column past commas in quotes and parentheses", () => {
    const create = `CREATE TABLE "t, x" (
      a TEXT DEFAULT 'x, y',
      "b c" INT GENERATED ALWAYS AS (max(a, ',')) STORED,
      d AS (a || 'z')
    )`
    expect(generatedExpression(create, "b c")).toBe("max(a, ',')")
    expect(generatedExpression(create, "D")).toBe("a || 'z'")
    expect(generatedExpression(create, "a")).toBeUndefined()
  })

  it("reads the terms and the predicate of an index", () => {
    expect(
      indexTerms(
        "CREATE INDEX i ON t (n DESC, email COLLATE NOCASE, (lower(a))) WHERE n > 1 AND b = 'New'",
      ),
    ).toEqual({
      terms: [
        { expression: "n", desc: true },
        { expression: "email", collate: "NOCASE", desc: false },
        { expression: "lower(a)", desc: false },
      ],
      where: "n > 1 AND b = 'New'",
    })
  })

  it("reads the names of table and column constraints", () => {
    expect(
      namedKeys(`CREATE TABLE t (
        a INT CONSTRAINT a_key UNIQUE,
        b INT CONSTRAINT "b fk" REFERENCES p (id),
        c INT UNIQUE,
        CONSTRAINT pk PRIMARY KEY (a, "b"),
        CONSTRAINT pair UNIQUE (b, a)
      )`),
    ).toEqual([
      { name: "a_key", kind: "u", columns: ["a"] },
      { name: "b fk", kind: "f", columns: ["b"] },
      { name: "pk", kind: "p", columns: ["a", "b"] },
      { name: "pair", kind: "u", columns: ["b", "a"] },
    ])
  })

  it("reads past comments", () => {
    const create = `CREATE TABLE t (
      -- the price, in cents
      price int, /* "net", x */
      -- twice
      double AS (price * 2 /* no tax */) STORED,
      note text DEFAULT '-- kept',
      -- one per price
      CONSTRAINT pair UNIQUE (price, note)
    )`
    expect(generatedExpression(create, "double")).toBe("price * 2")
    expect(namedKeys(create)).toEqual([{ name: "pair", kind: "u", columns: ["price", "note"] }])
    expect(indexTerms("CREATE INDEX i ON t (a) -- live rows\n WHERE b = '--x'").where).toBe(
      "b = '--x'",
    )
  })

  it("reads a predicate that follows WHERE without a space", () => {
    expect(indexTerms("CREATE UNIQUE INDEX i ON t(a) WHERE(gone = 0)").where).toBe("(gone = 0)")
    expect(indexSignature("CREATE UNIQUE INDEX i ON t(a) WHERE(gone = 0)")).not.toBe(
      indexSignature("CREATE UNIQUE INDEX i ON t(a)"),
    )
  })

  it("compares expressions by their tokens and keeps the case of strings", () => {
    expect(expressionSignature("(\"Qty\"  >0 AND state='New')")).toBe(
      expressionSignature("qty > 0 and state = 'New'"),
    )
    expect(expressionSignature("state = 'New'")).not.toBe(expressionSignature("state = 'new'"))
  })

  it("compares two indexes without their names", () => {
    expect(indexSignature('CREATE INDEX "a" ON "t" ("n", "m" DESC)')).toBe(
      indexSignature("create index b on t (n,m desc)"),
    )
    expect(indexSignature("CREATE UNIQUE INDEX a ON t (n)")).not.toBe(
      indexSignature("CREATE INDEX a ON t (n)"),
    )
  })
})
