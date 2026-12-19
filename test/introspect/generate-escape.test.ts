import fc from "fast-check"
import { describe, expect, it } from "vitest"

import { generateSchemaCode } from "../../src/introspect/generate.ts"
import type { IntrospectedSchema } from "../../src/introspect/types.ts"

const hostile = fc
  .array(
    fc.constantFrom(
      '"',
      "'",
      "`",
      "${",
      "}",
      "\\",
      "\n",
      "\r",
      "\u2028",
      "\u2029",
      "*/",
      "//",
      " ",
      "a",
      "b_1",
    ),
    { maxLength: 8 },
  )
  .map((parts) => parts.join(""))

function strip(code: string): string {
  return code
    .split("\n")
    .filter((line) => !line.startsWith("import "))
    .join("\n")
    .replace(/^export const /m, "const ")
    .replace(/\} as const\n$/, "}\n")
}

function parses(code: string): void {
  expect(() => new Function(strip(code))).not.toThrow()
}

type Call = [string, unknown[]]

function evaluate(code: string, name: string): { value: unknown; calls: Call[] } {
  const calls: Call[] = []
  const chain: unknown = new Proxy(() => {}, {
    get: (_t, prop) =>
      prop === "then"
        ? undefined
        : (...args: unknown[]) => {
            calls.push([String(prop), args])
            return chain
          },
  })
  const factory = (): unknown => chain
  const run = new Function(
    "text",
    "integer",
    "defineTable",
    "sql",
    `${strip(code)}\nreturn ${name}`,
  )
  const value = run(
    factory,
    factory,
    (...args: unknown[]) => args,
    (s: TemplateStringsArray) => s.raw.join(""),
  )
  return { value, calls }
}

const column = (name: string, extra: object = {}) => ({
  name,
  dataType: "text",
  nullable: true,
  isPrimaryKey: false,
  isUnique: false,
  ...extra,
})

describe("generateSchemaCode — catalog names are escaped", () => {
  it('a referenced table named a"b generates a parseable .references', () => {
    const schema: IntrospectedSchema = {
      dialect: "pg",
      tables: [
        {
          name: 'a"b',
          columns: [column("id", { dataType: "integer", isPrimaryKey: true })],
        },
        {
          name: "child",
          columns: [
            column("parent_id", {
              dataType: "integer",
              references: { table: 'a"b', column: 'i"d', onDelete: "CASCADE" },
            }),
          ],
        },
      ],
    }
    const code = generateSchemaCode(schema)
    expect(code).toContain('.references("a\\"b", "i\\"d")')
    parses(code)
  })

  it("a default that is a known SQL function is escaped like any template text", () => {
    const code = generateSchemaCode({
      dialect: "pg",
      tables: [
        {
          name: "t",
          columns: [column("at", { dataType: "timestamptz", defaultExpression: "now()" })],
        },
      ],
    })
    expect(code).toContain(".defaultTo(sql`now()`)")
    parses(code)
  })

  it("a column type that is not an identifier falls back to text() with a TODO", () => {
    const code = generateSchemaCode({
      dialect: "pg",
      tables: [{ name: "t", columns: [column("c", { dataType: "x(); evil()" })] }],
    })
    expect(code).toContain("c: text(), // TODO: TYPE x(); evil()")
    parses(code)
  })

  it("names with quotes, backticks, template openers and line separators keep their value", () => {
    fc.assert(
      fc.property(hostile, hostile, hostile, hostile, (table, col, ref, check) => {
        const schema: IntrospectedSchema = {
          dialect: "pg",
          tables: [
            {
              name: `t${table}`,
              columns: [
                column(`c${col}`, {
                  dataType: "integer",
                  references: { table: `r${ref}`, column: `k${ref}`, onDelete: "CASCADE" },
                }),
                column("id", { dataType: "integer", isPrimaryKey: true }),
              ],
              constraints: {
                primaryKey: { columns: ["id", `c${col}`] },
                checks: [{ name: `n${check}`, expression: `e${check}` }],
              },
            },
          ],
        }
        const { value, calls } = evaluate(generateSchemaCode(schema), "tables")
        const [name, columns, options] = (value as Record<string, unknown[]>)[`t${table}`]!
        expect(name).toBe(`t${table}`)
        expect(Object.keys(columns as object)).toContain(`c${col}`)
        expect(JSON.stringify(options)).toBe(
          JSON.stringify({
            constraints: {
              primaryKey: ["id", `c${col}`],
              checks: [{ name: `n${check}`, expression: `e${check}` }],
            },
          }),
        )
        const references = calls.find(([method]) => method === "references")!
        expect(references[1]).toEqual([`r${ref}`, `k${ref}`])
      }),
    )
  })

  it("every kind of object keeps hostile names parseable", () => {
    fc.assert(
      fc.property(hostile, (s) => {
        const schema: IntrospectedSchema = {
          dialect: "pg",
          tables: [{ name: `t${s}`, columns: [column(`c${s}`, { dataType: "bad type" + s })] }],
          enums: [{ name: `e${s}`, values: [`v${s}`, "other"] }],
          views: [{ name: `v${s}`, definition: `SELECT '${s}'` }],
          functions: [
            {
              name: `f${s}`,
              schema: `s${s}`,
              args: [{ name: `a${s}`, type: `t${s}`, mode: "OUT", default: `d${s}` }],
              returns: `r${s}`,
              language: "plpgsql",
              body: `BEGIN ${s} END`,
              volatility: "stable",
              strict: true,
              security: "definer",
              parallel: "safe",
            },
          ],
          triggers: [
            {
              name: `g${s}`,
              table: `t${s}`,
              timing: "AFTER",
              events: ["INSERT", "UPDATE"],
              updateOf: [`c${s}`],
              forEach: "ROW",
              when: `w${s}`,
              functionName: `f${s}`,
              functionSchema: `s${s}`,
              functionArgs: [`x${s}`],
            },
            {
              name: `orphan${s}`,
              table: `gone${s}`,
              timing: "BEFORE",
              events: ["DELETE"],
              forEach: "STATEMENT",
              functionName: "f",
            },
          ],
          rls: { [`t${s}`]: "force" },
          policies: [
            {
              name: `p${s}`,
              table: `t${s}`,
              command: "SELECT",
              permissive: false,
              roles: [`r${s}`],
              using: `u${s}`,
              withCheck: `k${s}`,
            },
            { name: `q${s}`, table: `other${s}`, command: "ALL", permissive: true, roles: [] },
          ],
        }
        parses(generateSchemaCode(schema))
      }),
    )
  })
})
