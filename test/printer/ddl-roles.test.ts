import { describe, expect, it } from "vitest"

import type { DDLNode } from "../../src/ast/ddl-nodes.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { DDLPrinter } from "../../src/printer/ddl.ts"
import type { SQLDialect } from "../../src/types.ts"

const print = (dialect: SQLDialect, node: DDLNode): string =>
  new DDLPrinter(dialect).print(node).sql

describe("roles and grants", () => {
  it("CREATE ROLE prints the attributes it is given, in one order", () => {
    expect(
      print("pg", {
        type: "create_role",
        name: "app_user",
        options: { login: true, createdb: false, connectionLimit: 5, inherit: false },
      }),
    ).toBe('CREATE ROLE "app_user" WITH NOCREATEDB NOINHERIT LOGIN CONNECTION LIMIT 5')
    expect(print("pg", { type: "create_role", name: "r", options: {} })).toBe('CREATE ROLE "r"')
  })

  it("quotes a role name", () => {
    expect(print("pg", { type: "create_role", name: 'a"b', options: {} })).toBe(
      'CREATE ROLE "a""b"',
    )
  })

  it("ALTER ROLE needs an attribute", () => {
    expect(
      print("pg", {
        type: "alter_role",
        name: "r",
        options: { superuser: true, bypassrls: false },
      }),
    ).toBe('ALTER ROLE "r" WITH SUPERUSER NOBYPASSRLS')
    expect(() => print("pg", { type: "alter_role", name: "r", options: {} })).toThrow(
      "has no attribute to change",
    )
  })

  it("DROP ROLE never drops what the role owns", () => {
    expect(print("pg", { type: "drop_role", name: "r", ifExists: true })).toBe(
      'DROP ROLE IF EXISTS "r"',
    )
    expect(print("pg", { type: "drop_role", name: "r" })).toBe('DROP ROLE "r"')
  })

  it("GRANT and REVOKE name the table and its namespace", () => {
    expect(
      print("pg", {
        type: "grant",
        privileges: ["SELECT", "UPDATE"],
        table: "invoices",
        schema: "billing",
        role: "app_user",
      }),
    ).toBe('GRANT SELECT, UPDATE ON TABLE "billing"."invoices" TO "app_user"')
    expect(
      print("pg", { type: "revoke", privileges: ["ALL"], table: "orders", role: "app_user" }),
    ).toBe('REVOKE ALL ON TABLE "orders" FROM "app_user"')
  })

  it("a privilege outside the list is refused, so no text reaches the statement", () => {
    expect(() =>
      print("pg", {
        type: "grant",
        privileges: ["SELECT; DROP TABLE t"],
        table: "orders",
        role: "r",
      }),
    ).toThrow('"SELECT; DROP TABLE t" is not a table privilege')
    expect(() =>
      print("pg", { type: "grant", privileges: [], table: "orders", role: "r" }),
    ).toThrow("no privilege named")
  })

  it.each(["mysql", "sqlite", "mssql"] as const)(
    "%s throws UnsupportedDialectFeatureError",
    (d) => {
      const nodes: DDLNode[] = [
        { type: "create_role", name: "r", options: {} },
        { type: "alter_role", name: "r", options: { login: true } },
        { type: "drop_role", name: "r" },
        { type: "grant", privileges: ["SELECT"], table: "t", role: "r" },
        { type: "revoke", privileges: ["SELECT"], table: "t", role: "r" },
      ]
      for (const node of nodes) {
        expect(() => print(d, node)).toThrow(UnsupportedDialectFeatureError)
        expect(() => print(d, node)).toThrow(`roles and grants is not supported in ${d}`)
      }
    },
  )
})
