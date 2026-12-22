import { readFileSync } from "node:fs"
import { resolve } from "node:path"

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

const heavy = (file: string): boolean =>
  /^src\/printer\/ddl(?:-(?:functions|maintenance|policies|sequences))?\.ts$/.test(file) ||
  file === "src/builder/ddl/schema-builder.ts" ||
  file.startsWith("src/migrate/") ||
  file.startsWith("src/introspect/") ||
  file.startsWith("src/sql/")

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

  it("sumak/ddl is where the DDL printer comes in", () => {
    expect(reachable("src/ddl.ts")).toContain("src/printer/ddl.ts")
  })
})
