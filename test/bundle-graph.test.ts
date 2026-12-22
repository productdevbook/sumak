import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { transformSync } from "esbuild"
import { describe, expect, it } from "vitest"

const root = resolve(".")

const RUNTIME_IMPORT = /(?:^|\n)(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?"(\.[^"]+)"/g

function readable(file: string): boolean {
  try {
    readFileSync(file, "utf8")
    return true
  } catch {
    return false
  }
}

function reachable(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [resolve(root, entry)]
  while (queue.length > 0) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    for (const m of readFileSync(file, "utf8").matchAll(RUNTIME_IMPORT)) {
      const target = resolve(file, "..", m[1]!)
      if (readable(target)) queue.push(target)
    }
  }
  return [...seen].map((f) => f.slice(root.length + 1))
}

/** Whether `file` runs an `import()`; one in a type or a comment does not count. */
function importsLater(file: string): boolean {
  const { code } = transformSync(readFileSync(file, "utf8"), {
    loader: "ts",
    minifyWhitespace: true,
  })
  return /\bimport\(/.test(code)
}

const heavy = (file: string): boolean =>
  /^src\/printer\/ddl(?:-(?:functions|maintenance|policies|sequences))?\.ts$/.test(file) ||
  file === "src/builder/ddl/schema-builder.ts" ||
  file.startsWith("src/migrate/") ||
  file.startsWith("src/introspect/") ||
  file.startsWith("src/sql/")

/** The source file of every entry in package.json. */
const entries: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(
    (
      JSON.parse(readFileSync("package.json", "utf8")) as {
        exports: Record<string, { default: string }>
      }
    ).exports,
  ).map(([entry, { default: file }]) => [
    entry,
    file.replace("./dist/", "src/").replace(/\.mjs$/, ".ts"),
  ]),
)

/** Entries a build or a command line loads, never the application itself. */
const TOOLS: ReadonlySet<string> = new Set(["./cli", "./sql/plugin", "./sql/register"])

describe("what importing sumak bundles", () => {
  it("sees the entry files and follows imports", () => {
    expect(reachable("src/index.ts")).toContain("src/sumak.ts")
    expect(reachable("src/index.ts")).toContain("src/query/select.ts")
    expect(reachable("src/pg.ts")).toContain("src/printer/base.ts")
  })

  it.each(["src/index.ts", "src/pg.ts", "src/mysql.ts", "src/sqlite.ts", "src/mssql.ts"])(
    "%s does not reach the DDL printer, the DDL schema builder, migrate, introspect or the SQL files",
    (entry) => {
      expect(reachable(entry).filter(heavy)).toEqual([])
    },
  )

  it("sumak/sql holds what running a file needs, not what describes one", () => {
    const files = reachable("src/sql.ts")
    expect(files.filter((file) => file.startsWith("src/sql/")).sort()).toEqual(["src/sql/file.ts"])
    expect(files.filter((file) => heavy(file) && !file.startsWith("src/sql/"))).toEqual([])
  })

  // A bundler told to write one file refuses an application with an import() in it.
  it.each(Object.keys(entries).filter((entry) => !TOOLS.has(entry)))(
    "%s reaches no module with an import()",
    (entry) => {
      expect(reachable(entries[entry]!).filter(importsLater)).toEqual([])
    },
  )

  it("tells an import() from the type of one", () => {
    expect(importsLater("src/cli/load-config.ts")).toBe(true)
    expect(readFileSync("src/printer/types.ts", "utf8")).toContain("import(")
    expect(importsLater("src/printer/types.ts")).toBe(false)
  })

  it("reaches the softDelete plugin through its factory only", () => {
    expect(reachable("src/sumak.ts")).not.toContain("src/plugin/soft-delete.ts")
    expect(reachable("src/plugin/factories.ts")).toContain("src/plugin/soft-delete.ts")
  })

  it("sumak/ddl is where the DDL printer comes in", () => {
    expect(reachable("src/ddl.ts")).toContain("src/printer/ddl.ts")
  })
})
