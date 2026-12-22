import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import {
  compare,
  compareDdl,
  hasExpectations,
  instrument,
  preludeImports,
  providedNames,
  readPages,
  staticProblems,
  statementsOf,
} from "./docs-snippets.ts"
import type { Expectation, Page, Prelude, Snippet, SnippetEngine, Source } from "./docs-snippets.ts"

const root = resolve(".")
const work = join(root, ".docs-check")
const problems: string[] = []

interface Db {
  readonly definition: unknown
}

/** Maps the lines of a written file back to the lines of its page. */
interface Origin {
  readonly page: string
  readonly parts: readonly Source[]
}
const origins = new Map<string, Origin>()

function pages(): string[] {
  const out = spawnSync("git", ["ls-files", "README.md", "MIGRATION.md", "docs/*.md"], {
    encoding: "utf8",
  })
  return out.stdout.split("\n").filter((line) => line !== "")
}

function pageLine({ page, parts }: Origin, line: number): string {
  let left = line - 1
  for (const part of parts) {
    const length = part.code.split("\n").length
    if (left <= length) return `${page}:${part.line + Math.max(left, 1) - 1}`
    left -= length
  }
  return page
}

function place(path: string, page: string, header: string, parts: readonly Source[], tail = "") {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, [header, ...parts.map((part) => part.code), tail].join("\n"))
  origins.set(path, { page, parts })
}

const preludePath = ({ page, name }: Prelude): string =>
  join(work, page.replace(/\W+/g, "-"), "preludes", `${name}.ts`)
const importPath = (from: string, to: string): string => {
  const path = relative(dirname(from), to)
  return path.startsWith(".") ? path : "./" + path
}

function writePrelude(page: Page, prelude: Prelude): void {
  const path = preludePath(prelude)
  const code = prelude.parts.map((part) => part.code).join("\n")
  const header = preludeImports(code, prelude.parent, page.preludes, (name) =>
    importPath(path, preludePath(page.preludes.get(name)!)),
  )
  place(
    path,
    prelude.page,
    header,
    prelude.parts,
    `export { ${[...new Set(providedNames(prelude))].join(", ")} }`,
  )
}

function writeSnippet(page: Page, snippet: Snippet): string {
  const dir = join(work, snippet.page.replace(/\W+/g, "-"), String(snippet.line))
  const path = join(dir, "snippet.ts")
  const parts = snippet.setup ? [snippet.setup, snippet] : [snippet]
  const code = parts.map((part) => part.code).join("\n")
  const header = preludeImports(code, snippet.prelude, page.preludes, (name) =>
    importPath(path, preludePath(page.preludes.get(name)!)),
  )
  place(path, snippet.page, header, parts)
  for (const file of snippet.files) {
    mkdirSync(dirname(join(dir, file.path)), { recursive: true })
    writeFileSync(join(dir, file.path), file.code + "\n")
  }
  if (!hasExpectations(snippet)) return path
  const run = join(dir, "run.ts")
  const ran = { line: snippet.line, code: instrument(snippet) }
  place(run, snippet.page, header, snippet.setup ? [snippet.setup, ran] : [ran])
  return path
}

function typecheck(files: readonly string[]): void {
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        lib: ["ESNext"],
        module: "ESNext",
        moduleResolution: "bundler",
        moduleDetection: "force",
        verbatimModuleSyntax: true,
        allowImportingTsExtensions: true,
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: ["node"],
      },
      files,
    }),
  )
  const tsc = spawnSync(join(root, "node_modules/.bin/tsc"), ["-p", work, "--pretty", "false"], {
    encoding: "utf8",
  })
  if (tsc.error) throw tsc.error
  let known = false
  let reported = false
  for (const line of (tsc.stdout + tsc.stderr).split("\n")) {
    const error = /^(.+?)\((\d+),\d+\): error (.*)$/.exec(line)
    const origin = error
      ? (origins.get(resolve(root, error[1]!)) ?? origins.get(resolve(work, error[1]!)))
      : undefined
    if (error || /error TS/.test(line)) reported = true
    if (error && origin) problems.push(`${pageLine(origin, Number(error[2]))}: ${error[3]}`)
    else if (/^\s+\S/.test(line) && known) problems[problems.length - 1] += "\n" + line
    else if (/error TS/.test(line)) problems.push(line)
    known = /error TS/.test(line) || (known && /^\s+\S/.test(line))
  }
  if (tsc.status !== 0 && !reported)
    problems.push(`tsc exited with ${tsc.status}\n${tsc.stdout}${tsc.stderr}`)
}

const isQuery = (value: unknown): value is { sql: string; params: readonly unknown[] } =>
  value !== null &&
  (typeof value === "object" || typeof value === "function") &&
  typeof (value as { sql?: unknown }).sql === "string" &&
  Array.isArray((value as { params?: unknown }).params)

async function run(snippets: readonly Snippet[]): Promise<void> {
  const load = (specifier: string): Promise<any> => import(specifier)
  const [{ sumak }, { generateDDL }, pg, mysql, sqlite, mssql] = await Promise.all(
    ["sumak", "sumak/ddl", "sumak/pg", "sumak/mysql", "sumak/sqlite", "sumak/mssql"].map(load),
  )
  const dialects: Record<SnippetEngine, () => unknown> = {
    pg: () => pg.pgDialect(),
    mysql: () => mysql.mysqlDialect(),
    mariadb: () => mysql.mysqlDialect({ flavor: "mariadb" }),
    sqlite: () => sqlite.sqliteDialect(),
    mssql: () => mssql.mssqlDialect(),
  }
  const instance = (engine: SnippetEngine, schema: unknown): Db =>
    sumak({ dialect: dialects[engine](), schema })

  for (const snippet of snippets) {
    const expected = new Map(
      statementsOf(snippet.code, snippet.line).map((s) => [s.line, s.expected] as const),
    )
    const compared = new Set<Expectation>()
    const check = (expectation: Expectation, value: unknown, engine?: SnippetEngine): void => {
      compared.add(expectation)
      if (isQuery(value)) problems.push(...compare(snippet.page, expectation, value))
      else if (typeof value === "string")
        problems.push(...compare(snippet.page, expectation, { sql: value, params: [] }))
      else if (value !== null && typeof value === "object" && "tables" in value) {
        const on = engine ?? "pg"
        const statements = (generateDDL(instance(on, value)) as { sql: string }[]).map((q) => q.sql)
        problems.push(...compareDdl(snippet.page, expectation, on, statements))
      } else
        problems.push(
          `${snippet.page}:${expectation.line}: the statement above this comment gives no SQL`,
        )
    }
    const outer = (db: () => Db): Db | undefined => {
      try {
        return db()
      } catch (error) {
        if (error instanceof ReferenceError) return undefined
        throw error
      }
    }
    const attempt = async (line: number, body: () => unknown): Promise<void> => {
      try {
        await body()
      } catch (error) {
        problems.push(`${snippet.page}:${line}: this statement throws ${String(error)}`)
      }
    }
    Object.assign(globalThis, {
      $docs: {
        async value(line: number, body: (db: Db | undefined) => unknown, db: () => Db) {
          for (const expectation of expected.get(line)!) {
            compared.add(expectation)
            await attempt(line, async () => {
              if (expectation.engines.length === 0) check(expectation, await body(outer(db)))
              for (const engine of expectation.engines)
                check(expectation, await body(instance(engine, db().definition)), engine)
            })
          }
        },
        async declared(line: number, value: unknown) {
          for (const expectation of expected.get(line)!) {
            compared.add(expectation)
            await attempt(line, () => {
              if (expectation.engines.length === 0) check(expectation, value)
              for (const engine of expectation.engines) check(expectation, value, engine)
            })
          }
        },
      },
    })
    const path = join(work, snippet.page.replace(/\W+/g, "-"), String(snippet.line), "run.ts")
    try {
      await import(pathToFileURL(path).href)
    } catch (error) {
      const at =
        error instanceof Error ? /[\\/]run\.ts:(\d+)/.exec(error.stack ?? "")?.[1] : undefined
      const where = at
        ? pageLine(origins.get(path)!, Number(at))
        : `${snippet.page}:${snippet.line}`
      problems.push(`${where}: this block throws ${String(error)}`)
      continue
    }
    for (const expectation of [...expected.values()].flat())
      if (!compared.has(expectation))
        problems.push(`${snippet.page}:${expectation.line}: this SQL comment was never compared`)
  }
}

async function main(): Promise<void> {
  if (!existsSync(join(root, "dist", "index.d.mts"))) {
    console.error("dist/ is missing: run bun run build first")
    process.exit(2)
  }
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work)
  try {
    const files: string[] = []
    const all: Snippet[] = []
    const texts = new Map(pages().map((name) => [name, readFileSync(join(root, name), "utf8")]))
    for (const page of readPages(texts).values()) {
      problems.push(...page.problems)
      for (const [name, prelude] of page.preludes) {
        if (name.includes("#")) continue
        writePrelude(page, prelude)
        files.push(preludePath(prelude))
      }
      for (const snippet of page.snippets) {
        problems.push(...staticProblems(snippet))
        files.push(writeSnippet(page, snippet))
        all.push(snippet)
      }
    }
    typecheck(files)
    const runnable = all.filter(hasExpectations)
    await run(runnable)
    if (problems.length > 0) {
      console.error(problems.join("\n"))
      console.error(`\n${problems.length} problem(s) in ${all.length} documentation snippets`)
      process.exitCode = 1
      return
    }
    console.log(
      `${all.length} documentation snippets type-check, ${runnable.length} print their SQL`,
    )
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

await main()
