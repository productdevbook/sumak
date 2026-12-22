import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(".")
const work = join(root, ".jsdoc-check")

const preludeModule = `import { boolean, defineSchema, integer, jsonb, multiTenant, serial, softDelete, sumak, text, timestamp } from "sumak"
import { mssqlDialect } from "sumak/mssql"
import { mysqlDialect } from "sumak/mysql"
import { geography, geometry, pgDialect, tstzrange, vector } from "sumak/pg"
import { sqliteDialect } from "sumak/sqlite"

export const schema = defineSchema({
  tables: {
    users: {
      id: serial().primaryKey(),
      name: text().notNull(),
      email: text().notNull(),
      age: integer(),
      active: boolean().notNull().defaultTo(true),
      deletedAt: timestamp(),
      bio: text(),
      tenantId: integer(),
      createdBy: integer(),
    },
    posts: {
      id: serial().primaryKey(),
      userId: integer().notNull(),
      title: text().notNull(),
      published: boolean().notNull().defaultTo(false),
      tenantId: integer(),
    },
    articles: {
      id: serial().primaryKey(),
      body: text().notNull(),
      meta: jsonb().notNull(),
      embedding: vector(3),
    },
    bookings: {
      id: serial().primaryKey(),
      during: tstzrange({ mode: "object" }).notNull(),
    },
    shops: {
      id: serial().primaryKey(),
      location: geography("Point", 4326).notNull(),
      area: geometry("Polygon", 4326).notNull(),
      route: geography("LineString", 4326),
    },
  },
})

export const db = sumak({ dialect: pgDialect(), schema })
export const db17 = sumak({ dialect: pgDialect({ version: 17 }), schema })
export const before = schema
export const after = schema
export const sqliteDb = sumak({ dialect: sqliteDialect(), schema })
export const mysqlDb = sumak({ dialect: mysqlDialect(), schema })
export const mssqlDb = sumak({ dialect: mssqlDialect(), schema })
export const softDeleteDb = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [softDelete({ tables: ["users"], column: "deletedAt" })],
})
export const tenantDb = sumak({
  dialect: pgDialect(),
  schema,
  plugins: [multiTenant({ tables: ["posts"], column: "tenantId", tenantId: 1, strict: true })],
})
`

const shims = `declare module "pg" {
  export class Client {
    constructor(options?: { connectionString?: string })
    connect(): Promise<void>
    query(
      sql: string,
      values?: readonly unknown[],
    ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>
    end(): Promise<void>
  }
  export class Pool {
    constructor(options?: { connectionString?: string })
    query(
      sql: string,
      values?: readonly unknown[],
    ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>
    connect(): Promise<{
      query(
        sql: string,
        values?: readonly unknown[],
      ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>
      release(err?: Error | boolean): void
    }>
    end(): Promise<void>
  }
}
declare module "pg-copy-streams" {
  export function from(sql: string): import("sumak/drivers/pg").PgCopyStream
}
declare module "pg-cursor" {
  export default class Cursor {
    constructor(text: string, values?: any[], config?: any)
    read(maxRows: number): Promise<any[]>
    close(): Promise<void>
  }
}
declare module "mssql" {
  const sql: {
    connect(connection: string): Promise<any>
    VarChar(length?: number): unknown
    NVarChar(length?: number): unknown
    Char(length?: number): unknown
    NChar(length?: number): unknown
    Decimal(precision?: number, scale?: number): unknown
    DateTime2: unknown
    BigInt: unknown
  }
  export default sql
}
declare module "better-sqlite3" {
  export default class Database {
    constructor(filename?: string)
    prepare(sql: string): any
    exec(sql: string): this
    close(): this
  }
}
declare module "bun" {
  interface Queryable {
    unsafe(query: string, values?: any[]): any
  }
  interface ReservedSQL extends Queryable {
    begin(work: (trx: Queryable) => Promise<any>): Promise<any>
    begin(modes: string, work: (trx: Queryable) => Promise<any>): Promise<any>
    release(): Promise<void>
    close(): Promise<void>
  }
  export class SQL {
    constructor(url: string)
    options: { adapter?: string }
    unsafe(query: string, values?: any[]): any
    reserve(options?: { signal?: AbortSignal }): Promise<ReservedSQL>
    close(): Promise<void>
  }
}
declare module "bun:sqlite" {
  export class Database {
    constructor(filename?: string)
    prepare(sql: string): any
    exec(sql: string): unknown
    close(): void
  }
}
declare module "@electric-sql/pglite" {
  export class PGlite {
    constructor(dataDir?: string)
    query(
      sql: string,
      params?: any[],
      options?: object,
    ): Promise<{ rows: any[]; affectedRows?: number }>
    exec(sql: string): Promise<unknown>
    transaction<T>(fn: (tx: Pick<PGlite, "query">) => Promise<T>): Promise<T>
    close(): Promise<void>
  }
}
declare module "@libsql/client" {
  export function createClient(config: {
    url: string
    authToken?: string
    intMode?: "number" | "bigint" | "string"
  }): import("sumak/drivers/libsql").LibsqlClient
}
declare module "@neondatabase/serverless" {
  export function neon(url: string): {
    query(text: string, params?: any[], options?: object): Promise<any>
    transaction(queries: any[], options?: object): Promise<any>
  }
}
declare module "@aws-sdk/client-rds-data" {
  export class RDSData {
    constructor(config: { region?: string })
    executeStatement(input: object, options?: object): Promise<any>
    beginTransaction(input: object, options?: object): Promise<any>
    commitTransaction(input: object, options?: object): Promise<any>
    rollbackTransaction(input: object, options?: object): Promise<any>
    destroy(): void
  }
}
declare module "postgres" {
  interface Queryable {
    unsafe(query: string, parameters?: any[], options?: object): any
    typed(value: string | null, oid: number): unknown
  }
  interface Sql extends Queryable {
    reserve(): Promise<Queryable & { release(): void }>
    end(): Promise<void>
  }
  export default function postgres(url: string): Sql
}
declare module "@opentelemetry/api" {
  export const context: { active(): unknown }
  export const trace: {
    getTracer(name: string): any
    setSpan(context: unknown, span: unknown): unknown
  }
}
`

const bareImports =
  'import { and, or, placeholder, sql, val } from "sumak"\nimport { count } from "sumak/pg"'

function headerFor(fence: Fence): string {
  const lines: string[] = []
  if (!fence.standalone) lines.push(bareImports)
  const declared = (name: string) =>
    new RegExp(`\\b(const|let|var|function)\\s+${name}\\b`).test(fence.code)
  const used = (name: string) => new RegExp(`\\b${name}\\b`).test(fence.code)
  const names = [
    "db",
    "db17",
    "schema",
    "sqliteDb",
    "mysqlDb",
    "mssqlDb",
    "softDeleteDb",
    "tenantDb",
    "before",
    "after",
  ].filter((n) => used(n) && !declared(n))
  if (names.length > 0) lines.push(`import { ${names.join(", ")} } from "./prelude.ts"`)
  lines.push("export {}")
  return lines.join("\n")
}

interface Fence {
  readonly file: string
  readonly line: number
  readonly code: string
  readonly standalone: boolean
}

const failures: string[] = []

// A sample that is right but fails because of a defect in the code it documents. An entry that no
// longer matches an error fails the check, so it is removed when the defect is fixed.
const knownDefects: { file: string; message: string }[] = []

function sourceFiles(): string[] {
  const out = spawnSync("git", ["ls-files", "src"], { encoding: "utf8" })
  return out.stdout.split("\n").filter((f) => f.endsWith(".ts"))
}

function fencesIn(file: string): Fence[] {
  const text = readFileSync(join(root, file), "utf8")
  const found: Fence[] = []
  for (const comment of text.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    const start = text.slice(0, comment.index).split("\n").length
    const lines = comment[0].split("\n").map((l) => l.replace(/^\s*\/?\*{1,2}\/?\s?/, ""))
    let open = -1
    for (let i = 0; i < lines.length; i++) {
      if (open < 0 && /^```ts\s*$/.test(lines[i]!)) open = i
      else if (open >= 0 && /^```\s*$/.test(lines[i]!)) {
        const code = lines.slice(open + 1, i).join("\n")
        found.push({
          file,
          line: start + open + 1,
          code,
          standalone: /^\s*import\s/m.test(code),
        })
        open = -1
      }
    }
  }
  return found
}

function staticChecks(fence: Fence): void {
  const where = `${fence.file}:${fence.line}`
  if (/import\s*\{[^}]*\b\w+Dialect\b[^}]*\}\s*from\s*"sumak"/.test(fence.code)) {
    failures.push(
      `${where}: a dialect is imported from "sumak"; import it from "sumak/pg" or another dialect entry`,
    )
  }
  let flat = fence.code
  for (let previous = ""; previous !== flat;) {
    previous = flat
    flat = flat
      .replace(/\[[^[\]]*\]/g, "[]")
      .replace(/\{[^{}]*\}/g, (m) => (/\bdialect\b/.test(m) ? m.replace(/[{}]/g, " ") : "()"))
  }
  if (/\bsumak\(\s*\{[^)]*\btables\s*[:,]/.test(fence.code.replace(/\[[^[\]]*\]/g, "[]"))) {
    failures.push(`${where}: sumak() takes a schema from defineSchema(), not tables`)
  }
}

const builderClasses = new Set([
  "SelectBuilder",
  "QueryRoot",
  "InsertBuilder",
  "InsertManyBuilder",
  "ConflictBuilder",
  "UpdateBuilder",
  "DeleteBuilder",
  "MergeTarget",
  "MergeBuilder",
  "MatchedClause",
  "BySourceClause",
  "NotMatchedClause",
  "SoftDeleteBuilder",
])

function checkMethodDocs(file: string): void {
  const lines = readFileSync(join(root, file), "utf8").split("\n")
  let cls: string | undefined
  const seen = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const c = line.match(/^(?:export )?(?:abstract )?class (\w+)/)
    if (c) {
      cls = c[1]
      continue
    }
    if (cls === undefined || !builderClasses.has(cls)) continue
    const m = line.match(
      /^  (?!private|protected|static|#|constructor|get |set |readonly|declare)(?:public )?(?:override )?(?:async )?\*?([\w$]+)(?:<|\()/,
    )
    if (!m || /^  (if|for|return|while|switch)\b/.test(line)) continue
    const name = m[1]!
    if (name.startsWith("visit")) continue
    const key = `${cls}.${name}`
    if (seen.has(key)) continue
    seen.add(key)
    let j = i - 1
    while (j >= 0 && /^\s*(@\w+|\/\/)/.test(lines[j]!)) j--
    let doc = ""
    if (/^\s*\*\//.test(lines[j] ?? "")) {
      let k = j
      while (k >= 0 && !/\/\*\*/.test(lines[k]!)) k--
      doc = lines.slice(k, j + 1).join("\n")
    }
    const summary = doc.split("\n").some((l) => /^\s*\*\s+[A-Za-z`]/.test(l) && !/@\w+/.test(l))
    if (!summary) failures.push(`${file}:${i + 1}: ${key} has no summary`)
    else if (!/@example/.test(doc)) failures.push(`${file}:${i + 1}: ${key} has no @example`)
  }
}

function main(): void {
  if (!existsSync(join(root, "dist", "index.d.mts"))) {
    console.error("dist/ is missing: run bun run build first")
    process.exit(2)
  }
  const files = sourceFiles()
  const fences = files.flatMap(fencesIn)
  for (const fence of fences) staticChecks(fence)
  for (const file of files.filter((f) => f.startsWith("src/query/"))) checkMethodDocs(file)

  rmSync(work, { recursive: true, force: true })
  mkdirSync(work)
  const origin = new Map<string, Fence>()
  const headers = new Map<string, number>()
  writeFileSync(join(work, "prelude.ts"), preludeModule)
  writeFileSync(join(work, "shims.d.ts"), shims)
  fences.forEach((fence, i) => {
    const name = `f${i}.ts`
    origin.set(name, fence)
    const header = headerFor(fence)
    headers.set(name, header.split("\n").length)
    writeFileSync(join(work, name), header + "\n" + fence.code + "\n")
  })
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "ESNext",
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: ["node"],
      },
      include: ["*.ts"],
    }),
  )
  const matched = new Set<(typeof knownDefects)[number]>()
  try {
    const tsc = spawnSync(join(root, "node_modules/.bin/tsc"), ["-p", work, "--pretty", "false"], {
      encoding: "utf8",
    })
    for (const line of (tsc.stdout + tsc.stderr).split("\n")) {
      const m = line.match(/^(?:\.jsdoc-check\/)?(f\d+\.ts)\((\d+),\d+\): (.*)$/)
      if (!m) {
        if (/error TS/.test(line)) failures.push(line)
        continue
      }
      const fence = origin.get(m[1]!)!
      const offset = headers.get(m[1]!)!
      const known = knownDefects.find((d) => d.file === fence.file && m[3]!.includes(d.message))
      if (known) {
        matched.add(known)
        continue
      }
      failures.push(`${fence.file}:${fence.line + Number(m[2]) - offset}: ${m[3]}`)
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }

  for (const d of knownDefects) {
    if (!matched.has(d))
      failures.push(
        `${d.file}: the known defect "${d.message}" is gone: remove it from knownDefects`,
      )
  }

  if (failures.length > 0) {
    console.error(failures.join("\n"))
    console.error(`\n${failures.length} problem(s) in ${fences.length} JSDoc samples`)
    process.exit(1)
  }
  console.log(`${fences.length} JSDoc samples type-check against dist/`)
}

main()
