import { describe, expect, it } from "vitest"

import { InvalidConfigError } from "../../src/errors.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import type { IntrospectedColumn, IntrospectedSchema } from "../../src/introspect/types.ts"

const column = (name: string, extra: Partial<IntrospectedColumn> = {}): IntrospectedColumn => ({
  name,
  dataType: "text",
  nullable: true,
  isPrimaryKey: false,
  isUnique: false,
  ...extra,
})

const schemaOf = (...columns: IntrospectedColumn[]): IntrospectedSchema => ({
  dialect: "pg",
  tables: [{ name: "users", columns }],
})

const users = schemaOf(
  column("name"),
  column("user_preferences", { dataType: "jsonb", nullable: false }),
  column("raw_payload", { dataType: "json" }),
  column("history", { dataType: "jsonb" }),
)

describe("generateSchemaCode — types of JSON columns", () => {
  it("writes the type argument and one sorted type import per module", () => {
    const code = generateSchemaCode(users, {
      types: {
        "users.user_preferences": "UserPreferences from ./types",
        "users.raw_payload": "Payload from @app/payloads",
        "users.history": "History from ./types",
      },
    })
    expect(code).toContain("userPreferences: jsonb<UserPreferences>().notNull(),")
    expect(code).toContain("rawPayload: json<Payload>(),")
    expect(code).toContain("history: jsonb<History>(),")
    expect(code.split("\n").filter((l) => l.startsWith("import type"))).toEqual([
      'import type { History, UserPreferences } from "./types"',
      'import type { Payload } from "@app/payloads"',
    ])
  })

  it("writes no type import without the option", () => {
    expect(generateSchemaCode(users)).not.toContain("import type")
  })

  it.each([
    ["users.gone", "A from ./a", 'types: "users.gone" names no introspected column'],
    ["user_preferences", "A from ./a", 'types: "user_preferences" names no introspected column'],
    ["users.name", "A from ./a", "only json and jsonb take a type"],
    ["users.user_preferences", "A", 'write it as "Type from module"'],
    ["users.user_preferences", "A<B> from ./a", 'write it as "Type from module"'],
    ["users.user_preferences", "", 'write it as "Type from module"'],
  ])("refuses %j: %j", (key, value, message) => {
    const run = () => generateSchemaCode(users, { types: { [key]: value } })
    expect(run).toThrow(InvalidConfigError)
    expect(run).toThrow(message)
  })

  it("refuses one type name from two modules", () => {
    expect(() =>
      generateSchemaCode(users, {
        types: { "users.user_preferences": "A from ./a", "users.history": "A from ./b" },
      }),
    ).toThrow(InvalidConfigError)
  })
})

describe("generateSchemaCode — column comments", () => {
  it("writes a JSDoc block above the column and .comment()", () => {
    const code = generateSchemaCode(
      schemaOf(
        column("one", { comment: "The display name" }),
        column("two", { comment: 'First */ line\n\nThird "line"' }),
        column("three"),
      ),
    )
    expect(code).toContain(
      [
        "    /** The display name */",
        '    one: text().comment("The display name"),',
        "    /**",
        "     * First *\\/ line",
        "     *",
        '     * Third "line"',
        "     */",
        '    two: text().comment("First */ line\\n\\nThird \\"line\\""),',
        "    three: text(),",
      ].join("\n"),
    )
  })
})

describe("generateSchemaCode — onWarning", () => {
  it("is called for every TODO and every customType, naming the object", () => {
    const warnings: string[] = []
    const schema: IntrospectedSchema = {
      dialect: "mssql",
      tables: [
        {
          name: "users",
          columns: [
            column("flags", { dataType: "tinyint", customType: "tinyint" }),
            column("odd", { dataType: "a b" }),
          ],
          indexes: [
            { name: "ix_filtered", columns: ["flags"], undeclarable: "it has a filter" },
          ] as never,
        },
      ],
    }
    const code = generateSchemaCode(schema, { onWarning: (w) => warnings.push(w) })
    expect(warnings).toHaveLength(3)
    expect(warnings[0]).toBe(
      'column "users.flags" has the type tinyint, which no column factory prints; it is a customType',
    )
    expect(warnings[1]).toContain('column "users.odd": ')
    expect(warnings[2]).toBe('index "ix_filtered" on "users" left out: it has a filter')
    expect(code.match(/\/\/ TODO: /g)).toHaveLength(2)
  })
})
