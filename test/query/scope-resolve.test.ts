import { describe, expect, it } from "vitest"

import type { SelectNode } from "../../src/ast/nodes.ts"
import { cteNames, findTable, resolveColumn, scopeOf } from "../../src/query/scope-resolve.ts"

type Table = { readonly columns: Readonly<Record<string, true>> }

const tables: Readonly<Record<string, Table>> = {
  users: { columns: { id: true, name: true } },
  posts: { columns: { id: true, title: true } },
  "billing.invoices": { columns: { id: true, total: true } },
}

const owns = (s: { kind: string; table?: Table }, column: string): boolean =>
  s.kind === "table" && s.table !== undefined && Object.hasOwn(s.table.columns, column)

const scope = (
  refs: Parameters<typeof scopeOf>[0],
  ctes: ReadonlyMap<string, undefined> = new Map(),
) => scopeOf<Table, undefined>(refs, tables, ctes)

describe("findTable", () => {
  it("takes schema.name before the bare name", () => {
    expect(findTable(tables, { schema: "billing", name: "invoices" })?.key).toBe("billing.invoices")
    expect(findTable(tables, { name: "users" })?.key).toBe("users")
  })

  it("finds a table the withSchema plugin qualified after the key was typed", () => {
    expect(findTable(tables, { schema: "app", name: "users" })?.key).toBe("users")
  })

  it("finds nothing for a table the schema lacks", () => {
    expect(findTable(tables, { name: "ghosts" })).toBeUndefined()
    expect(findTable(tables, { name: "toString" })).toBeUndefined()
  })
})

describe("scopeOf", () => {
  it("keys a source by its alias, else by its name", () => {
    const s = scope([
      { type: "table_ref", name: "users", alias: "u" },
      { type: "table_ref", name: "posts" },
    ])
    expect([...s.sources.keys()]).toEqual(["u", "posts"])
    expect(s.opaque).toBe(false)
  })

  it("is opaque for a table the schema lacks, a derived table without a deriver and a CTE it does not model", () => {
    expect(scope([{ type: "table_ref", name: "ghosts" }]).opaque).toBe(true)
    const sub: SelectNode = {
      type: "select",
      distinct: false,
      columns: [],
      joins: [],
      groupBy: [],
      orderBy: [],
      ctes: [],
    }
    expect(scope([{ type: "subquery", query: sub, alias: "d" }]).opaque).toBe(true)
    expect(
      scope(
        [{ type: "table_ref", name: "x" }],
        cteNames({ ctes: [{ name: "x", query: sub, recursive: false }] }),
      ).opaque,
    ).toBe(true)
  })

  it("derives a subquery when it is given a deriver", () => {
    const sub: SelectNode = {
      type: "select",
      distinct: false,
      columns: [],
      joins: [],
      groupBy: [],
      orderBy: [],
      ctes: [],
    }
    const s = scopeOf<Table, string>(
      [{ type: "subquery", query: sub, alias: "d" }],
      tables,
      new Map(),
      () => "out",
    )
    expect(s.sources.get("d")).toEqual({ kind: "derived", outputs: "out" })
    expect(s.opaque).toBe(false)
  })
})

describe("resolveColumn", () => {
  const both = scope([
    { type: "table_ref", name: "users", alias: "u" },
    { type: "table_ref", name: "posts", alias: "p" },
  ])

  it("takes the source of a qualified name", () => {
    const found = resolveColumn([both], "p", "id", owns)
    expect(found.kind === "source" && found.source.kind === "table" && found.source.key).toBe(
      "posts",
    )
  })

  it("takes the only owner of a bare name", () => {
    const found = resolveColumn([both], undefined, "title", owns)
    expect(found.kind === "source" && found.source.kind === "table" && found.source.key).toBe(
      "posts",
    )
  })

  it("lists every owner of a bare name two sources have", () => {
    const found = resolveColumn([both], undefined, "id", owns)
    expect(found.kind).toBe("ambiguous")
    expect(found.kind === "ambiguous" && found.sources.length).toBe(2)
  })

  it("finds nothing for an alias that no scope has, and stops at an opaque scope", () => {
    expect(resolveColumn([both], "x", "id", owns).kind).toBe("none")
    const opaque = scope([{ type: "table_ref", name: "ghosts" }])
    expect(resolveColumn([both, opaque], "u", "id", owns).kind).toBe("none")
  })

  it("looks outward for a correlated reference", () => {
    const inner = scope([{ type: "table_ref", name: "posts", alias: "p" }])
    const outer = scope([{ type: "table_ref", name: "users", alias: "u" }])
    const found = resolveColumn([outer, inner], "u", "name", owns)
    expect(found.kind === "source" && found.source.kind === "table" && found.source.key).toBe(
      "users",
    )
  })
})
