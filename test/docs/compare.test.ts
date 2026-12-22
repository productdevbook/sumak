import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { readPage, statementsOf } from "../../scripts/docs-snippets.ts"
import type { Snippet } from "../../scripts/docs-snippets.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"

const TOPICS = [
  "Schema",
  "Select",
  "Insert and returning",
  "Upsert",
  "Transactions",
  "Migrations",
  "Prepared statements",
]
const versionOf = (name: string): string =>
  (JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")) as { version: string })
    .version

describe.each([
  ["coming-from-drizzle", "drizzle-orm", "drizzle"],
  ["coming-from-kysely", "kysely", "kysely"],
])("docs/%s.md", (page, library, prelude) => {
  const text = readFileSync(`docs/${page}.md`, "utf8")
  const sections = text.split(/^## /m).slice(1)
  const { snippets, problems } = readPage(page, text)
  const under = (topic: string): Snippet[] => {
    const start = text.slice(0, text.indexOf(`\n## ${topic}\n`)).split("\n").length
    const end = start + sections.find((s) => s.startsWith(`${topic}\n`))!.split("\n").length
    return snippets.filter(({ line }) => line > start && line <= end)
  }
  const isTheirs = (s: Snippet): boolean =>
    s.prelude === prelude || new RegExp(`from "${library}["/]`).test(s.code)

  it("maps each topic", () => {
    expect(problems).toEqual([])
    expect(sections.map((section) => section.split("\n")[0])).toEqual(TOPICS)
  })

  it("leaves no block out of the type check", () => {
    expect(text.match(/^```ts.*$/gm)!.filter((fence) => !/^```ts(?: norun)?$/.test(fence))).toEqual(
      [],
    )
  })

  it.each(TOPICS.filter((topic) => topic !== "Migrations"))("shows both sides of %s", (topic) => {
    const blocks = under(topic)
    expect(blocks.filter(isTheirs).length).toBeGreaterThan(0)
    expect(blocks.filter((s) => !isTheirs(s)).length).toBeGreaterThan(0)
  })

  it.each(["Select", "Insert and returning", "Upsert", "Prepared statements"])(
    "compares the SQL of sumak under %s",
    (topic) => {
      const compared = under(topic)
        .filter((s) => !isTheirs(s) && s.kind === "ts")
        .flatMap((s) => statementsOf(s.code).flatMap(({ expected }) => expected))
      expect(compared.length).toBeGreaterThan(0)
    },
  )

  it("says what the introspected file exports", () => {
    const exportedFor = (column: string): string | undefined =>
      /export const (\w+)/.exec(
        generateSchemaCode({
          dialect: "pg",
          tables: [
            {
              name: "posts",
              columns: [
                {
                  name: column,
                  dataType: "integer",
                  nullable: false,
                  isPrimaryKey: false,
                  isUnique: false,
                },
              ],
            },
          ],
        }),
      )?.[1]
    expect(exportedFor("user_id")).toBe("schema")
    expect(exportedFor("userId")).toBe("tables")
    expect(text).toContain("exports the finished `schema` when the columns are in snake_case")
  })

  it("names the version its code is checked with", () => {
    const [major, minor] = versionOf(library).split(".")
    expect(text).toContain(`\`${library}\` ${major}.${minor}`)
  })
})

it("creates Kysely's Migrator with the properties it requires", () => {
  const types = readFileSync("node_modules/kysely/dist/migration/migrator.d.ts", "utf8")
  const props = types.slice(types.indexOf("interface MigratorProps"))
  const required = [...props.slice(0, props.indexOf("\n}")).matchAll(/^ {4}readonly (\w+):/gm)]
  expect(readFileSync("docs/coming-from-kysely.md", "utf8")).toContain(
    `new Migrator({ ${required.map((m) => m[1]).join(", ")} })`,
  )
})
