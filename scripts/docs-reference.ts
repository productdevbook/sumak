import { readFileSync, writeFileSync } from "node:fs"

import { generateDDL } from "../src/builder/ddl/db.ts"
import { FEATURES } from "../src/dialect/features.ts"
import type { FeatureDef } from "../src/dialect/features.ts"
import { ENGINE_NAMES, MINIMUM_VERSIONS, versionAtLeast } from "../src/dialect/version.ts"
import type { Engine } from "../src/dialect/version.ts"
import { UnsupportedDialectFeatureError } from "../src/errors.ts"
import * as core from "../src/index.ts"
import { defineSchema, sumak } from "../src/index.ts"
import type { ColumnBuilder, Schema } from "../src/index.ts"
import { datetime2, money, mssqlDialect, nvarchar } from "../src/mssql.ts"
import { decimal, mediumint, mysqlDialect, tinyint, year } from "../src/mysql.ts"
import * as pg from "../src/pg.ts"
import { pgDialect } from "../src/pg.ts"
import { blob, sqliteDialect } from "../src/sqlite.ts"
import { driverTable } from "./driver-table.ts"
import { errorTable } from "./error-table.ts"

const ENGINES = Object.keys(ENGINE_NAMES) as Engine[]

function table(head: readonly string[], body: readonly (readonly string[])[]): string {
  const rows = body.map((row) => row.map((cell) => cell.replaceAll("|", "\\|")))
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)))
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, i) => cell.padEnd(widths[i]!)).join(" | ")} |`
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n")
}

/** "yes" on every supported version, the first version that has it, or "no". */
export function support(feature: FeatureDef, engine: Engine): string {
  const since = feature.since[engine]
  if (since === undefined) return "no"
  return versionAtLeast(MINIMUM_VERSIONS[engine], since) ? "yes" : `from ${since}`
}

export function dialectMatrix(): string {
  const versions = ENGINES.map((e) => `${ENGINE_NAMES[e]} ${MINIMUM_VERSIONS[e].raw}`)
  return `# Dialect matrix

What each database has. Generated from \`FEATURES\` by \`scripts/docs-reference.ts\`; do not edit.

"yes" holds from the oldest version sumak supports (${versions.join(", ")}), "from 17" needs that version in the dialect, as in \`pgDialect({ version: 17 })\`. "no" means the database lacks it: sumak prints another form where there is one, and else throws \`UnsupportedDialectFeatureError\` with the hint of the last column. The key is what \`supportsFeature(dialect, key)\` takes. [Dialects](./dialects.md) describes how versions work.

${table(
  ["Feature", "Key", ...ENGINES.map((e) => ENGINE_NAMES[e]), "Without it"],
  Object.entries<FeatureDef>(FEATURES).map(([key, feature]) => [
    feature.label,
    `\`${key}\``,
    ...ENGINES.map((e) => support(feature, e)),
    feature.hint,
  ]),
)}
`
}

export interface ApiName {
  readonly name: string
  readonly type: boolean
  readonly experimental: boolean
}

/** The names of an api/ report, and whether each is only a type. */
export function apiNames(report: string): ApiName[] {
  const names: ApiName[] = []
  for (const section of report
    .replaceAll("\r\n", "\n")
    .matchAll(/^## (\S+)\n\n((?:- .*\n)+)\n`{4}ts\n([\s\S]*?)\n`{4}$/gm)) {
    const [, name, facts, declarations] = section
    const code = declarations!.replaceAll(/\/\*[\s\S]*?\*\//g, "")
    names.push({
      name: name!,
      type: !/^(?:export )?(?:declare )?(?:abstract )?(?:class|const|let|function|namespace|enum) /m.test(
        code,
      ),
      experimental: facts!.includes("- stability: experimental"),
    })
  }
  const headings = report.match(/^- stability: /gm)?.length ?? 0
  if (headings !== names.length)
    throw new Error(`read ${names.length} of the ${headings} names of ${report.split("\n")[0]}`)
  return names
}

function entryNames(key: string): ApiName[] {
  return apiNames(readFileSync(`api/${key === "." ? "sumak" : key.slice(2)}.api.md`, "utf8"))
}

export function importMap(): string {
  const { exports } = JSON.parse(readFileSync("package.json", "utf8")) as { exports: object }
  const list = (names: readonly ApiName[]): string =>
    names.map((n) => `\`${n.name}\`${n.experimental ? " (experimental)" : ""}`).join(", ")
  const sections = Object.keys(exports).map((key) => {
    const names = entryNames(key)
    const values = names.filter((n) => !n.type)
    const types = names.filter((n) => n.type)
    return [
      `## ${key === "." ? "sumak" : "sumak/" + key.slice(2)}`,
      ...(names.length === 0 ? ["Exports nothing; importing it is what it is for."] : []),
      ...(values.length > 0 ? [`Values: ${list(values)}`] : []),
      ...(types.length > 0 ? [`Types: ${list(types)}`] : []),
    ].join("\n\n")
  })
  return `# Import map

What each entry of the package exports. Generated from \`exports\` in \`package.json\` and the reports in [\`api/\`](../api) by \`scripts/docs-reference.ts\`; do not edit. An experimental name can change in any version.

${sections.join("\n\n")}
`
}

type AnyColumn = ColumnBuilder<any, any, any>

const COLUMNS: Readonly<Record<string, () => AnyColumn>> = {
  "integer()": () => core.integer(),
  "smallint()": () => core.smallint(),
  "bigint()": () => core.bigint(),
  "serial().primaryKey()": () => core.serial().primaryKey(),
  "bigserial().primaryKey()": () => core.bigserial().primaryKey(),
  "numeric(10, 2)": () => core.numeric(10, 2),
  "real()": () => core.real(),
  "doublePrecision()": () => core.doublePrecision(),
  "boolean()": () => core.boolean(),
  "text()": () => core.text(),
  "varchar(40)": () => core.varchar(40),
  "char(2)": () => core.char(2),
  "uuid()": () => core.uuid(),
  "timestamp()": () => core.timestamp(),
  "timestamptz()": () => core.timestamptz(),
  "date()": () => core.date(),
  "time()": () => core.time(),
  "interval()": () => core.interval(),
  "json()": () => core.json(),
  "jsonb()": () => core.jsonb(),
  "bytea()": () => core.bytea(),
  "text().array()": () => core.text().array(),
  "inet()": () => pg.inet(),
  "cidr()": () => pg.cidr(),
  "macaddr()": () => pg.macaddr(),
  "tsvector()": () => pg.tsvector(),
  "citext()": () => pg.citext(),
  "geometry()": () => pg.geometry(),
  'geometry("Polygon", 3857)': () => pg.geometry("Polygon", 3857),
  "geography()": () => pg.geography(),
  'geography("Point", 4326)': () => pg.geography("Point", 4326),
  "int4range()": () => pg.int4range(),
  "int8range()": () => pg.int8range(),
  "numrange()": () => pg.numrange(),
  "tsrange()": () => pg.tsrange(),
  "tstzrange()": () => pg.tstzrange(),
  "daterange()": () => pg.daterange(),
  "int4multirange()": () => pg.int4multirange(),
  "int8multirange()": () => pg.int8multirange(),
  "nummultirange()": () => pg.nummultirange(),
  "tsmultirange()": () => pg.tsmultirange(),
  "tstzmultirange()": () => pg.tstzmultirange(),
  "datemultirange()": () => pg.datemultirange(),
  "vector(3)": () => pg.vector(3),
  "tinyint()": () => tinyint(),
  "mediumint()": () => mediumint(),
  "year()": () => year(),
  "decimal(10, 2)": () => decimal(10, 2),
  "blob()": () => blob(),
  "nvarchar(40)": () => nvarchar(40),
  "datetime2(3)": () => datetime2(3),
  "money()": () => money(),
}

const INSTANCES = {
  pg: (schema: Schema) => sumak({ dialect: pgDialect(), schema }),
  mysql: (schema: Schema) => sumak({ dialect: mysqlDialect(), schema }),
  mariadb: (schema: Schema) => sumak({ dialect: mysqlDialect({ flavor: "mariadb" }), schema }),
  sqlite: (schema: Schema) => sumak({ dialect: sqliteDialect(), schema }),
  mssql: (schema: Schema) => sumak({ dialect: mssqlDialect(), schema }),
} satisfies Record<Engine, unknown>

/** The type CREATE TABLE gets for a column, or "no" when the database has none. */
export function columnType(engine: Engine, column: AnyColumn): string {
  const schema: Schema = defineSchema({ tables: { t: { c: column } } })
  try {
    const [create] = generateDDL(INSTANCES[engine](schema))
    const type = /[("`[]c["`\]] (.*)\)$/s.exec(create!.sql)?.[1]
    if (type === undefined) throw new Error(`no column in ${create!.sql}`)
    return `\`${type.replace(/ NOT NULL$/, "")}\``
  } catch (error) {
    if (error instanceof UnsupportedDialectFeatureError) return "no"
    throw error
  }
}

export function typeTable(): string {
  return table(
    ["Factory", ...ENGINES.map((e) => ENGINE_NAMES[e])],
    Object.entries(COLUMNS).map(([call, make]) => [
      `\`${call}\``,
      ...ENGINES.map((engine) => columnType(engine, make())),
    ]),
  )
}

/** Puts a table between the `name:start` and `name:end` comments of a page. */
export function replaceTable(page: string, name: string, content: string): string {
  const [start, end] = [`<!-- ${name}:start -->`, `<!-- ${name}:end -->`]
  const from = page.indexOf(start)
  const to = page.indexOf(end)
  if (from < 0 || to < from) throw new Error(`the ${start} ... ${end} comments are missing`)
  return `${page.slice(0, from)}${start}\n\n${content}\n\n${page.slice(to)}`
}

/** Every page with generated content, as it must be. */
export function referencePages(): Map<string, string> {
  const { peerDependencies } = JSON.parse(readFileSync("package.json", "utf8")) as {
    peerDependencies: Record<string, string>
  }
  const within = (path: string, name: string, content: string): [string, string] => [
    path,
    replaceTable(readFileSync(path, "utf8"), name, content),
  ]
  return new Map([
    ["docs/dialect-matrix.md", dialectMatrix()],
    ["docs/import-map.md", importMap()],
    within("docs/errors.md", "error-table", errorTable()),
    within("docs/drivers.md", "driver-table", driverTable(peerDependencies)),
    within("docs/data-types.md", "type-table", typeTable()),
  ])
}

function current(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

if (process.argv[1]?.endsWith("docs-reference.ts")) {
  const stale = [...referencePages()].filter(([path, content]) => current(path) !== content)
  if (process.argv.includes("--check")) {
    for (const [path] of stale) console.error(`${path} differs from what the code says`)
    if (stale.length > 0) {
      console.error("Run `bun run docs:reference` and commit the result.")
      process.exit(1)
    }
  } else for (const [path, content] of stale) writeFileSync(path, content)
}
