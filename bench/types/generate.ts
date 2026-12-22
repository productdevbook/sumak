import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const TABLE_COUNTS = [10, 50, 100] as const
export const QUERY_COUNT = 50

const table = (i: number) => `table${i}: {
      id: serial().primaryKey(),
      name: text().notNull(),
      note: text(),
      amount: integer().notNull(),
      score: doublePrecision(),
      active: boolean().notNull().defaultTo(true),
      data: jsonb<{ tags: string[] }>(),
      createdAt: timestamp().notNull(),
      parentId: integer().references("table${Math.max(0, i - 1)}", "id"),
    },`

const relation = (i: number) => {
  const parent = `table${Math.max(0, i - 1)}`
  return `table${i}: { parent: r.one("${parent}", { from: "parentId", to: "id" }), siblings: r.many("table${i}", { from: "parentId", to: "parentId" }) },`
}

export function schemaSource(tables: number): string {
  return `import {
  boolean,
  defineSchema,
  doublePrecision,
  integer,
  jsonb,
  serial,
  sumak,
  text,
  timestamp,
} from "sumak"
import { pgDialect } from "sumak/pg"

export const schema = defineSchema({
  tables: {
    ${Array.from({ length: tables }, (_, i) => table(i)).join("\n    ")}
  },
  relations: (r) => ({
    ${Array.from({ length: tables }, (_, i) => relation(i)).join("\n    ")}
  }),
})

export const db = sumak({ dialect: pgDialect(), schema })
`
}

const SHAPES: ((n: number, t: string, u: string) => string)[] = [
  (n, t) => `export const q${n} = db
  .selectFrom("${t}")
  .select("id", "name")
  .where(({ ${t} }) => and(${t}.id.eq(${n}), ${t}.active.eq(true)))
  .orderBy("id")
  .toSQL()`,
  (n, t, u) => `export const q${n} = db
  .selectFrom("${t}")
  .leftJoin("${u}", ({ ${t}, ${u} }) => ${t}.parentId.eq(${u}.id))
  .select(({ ${t}, ${u} }) => ({ id: ${t}.id, parent: ${u}.name }))
  .where(({ ${t} }) => ${t}.amount.gt(${n}))
  .toSQL()`,
  (n, t) => `export const q${n} = db
  .insertInto("${t}")
  .values({ name: "n${n}", amount: ${n}, createdAt: new Date(0) })
  .returning("id", "createdAt")
  .toSQL()`,
  (n, t) => `export const q${n} = db
  .update("${t}")
  .set({ note: "n${n}", score: ${n} })
  .where(({ ${t} }) => ${t}.id.eq(${n}))
  .returningAll()
  .toSQL()`,
  (n, t) => `export const q${n} = db
  .selectFrom("${t}")
  .select("active")
  .select({ total: count() })
  .groupBy("active")
  .toSQL()`,
  (n, t) => `export const q${n} = db
  .selectFrom("${t}")
  .select("id", "name")
  .with({
    parent: { select: ["name"] },
    siblings: { select: ["id", "amount"], orderBy: (s) => s.siblings.id.desc(), limit: 3 },
  })
  .many()`,
  (n, t, u) => `export const q${n} = db
  .with("recent", db.selectFrom("${u}").select("id", "amount"))
  .selectFrom("${t}")
  .innerJoin("recent", ({ ${t}, recent }) => ${t}.parentId.eq(recent.id))
  .select(({ ${t}, recent }) => ({ name: ${t}.name, amount: recent.amount }))
  .toSQL()`,
  (n, t) => `export const q${n} = db
  .selectFrom("${t}")
  .select("id", "createdAt")
  .cursor(({ ${t} }) => [${t}.createdAt.desc(), ${t}.id], { limit: ${n + 1} })
  .page()`,
  (n, t, u) => `export const q${n} = db
  .mergeInto("${t}")
  .using("${u}", ({ ${t}, ${u} }) => ${t}.id.eq(${u}.id))
  .whenMatched()
  .update({ note: "n${n}" })
  .whenNotMatched()
  .insert(({ ${u} }) => ({ name: ${u}.name, amount: ${u}.amount, createdAt: ${u}.createdAt }))
  .toSQL()`,
]

export function queriesSource(tables: number): string {
  const queries = Array.from({ length: QUERY_COUNT }, (_, n) => {
    const i = Math.floor((n * tables) / QUERY_COUNT)
    return SHAPES[n % SHAPES.length]!(n, `table${i}`, `table${(i + 1) % tables}`)
  })
  return `import { and } from "sumak"
import { count } from "sumak/pg"

import { db } from "./schema.ts"

${queries.join("\n\n")}

// @ts-expect-error a column the table does not have
db.selectFrom("table0").select("missing")
`
}

export function writeFixture(dir: string, tables: number): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "schema.ts"), schemaSource(tables))
  writeFileSync(join(dir, "queries.ts"), queriesSource(tables))
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2022",
        lib: ["esnext", "dom"],
        module: "esnext",
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        strict: true,
        skipLibCheck: true,
        types: [],
      },
      files: ["schema.ts", "queries.ts"],
    }),
  )
}
