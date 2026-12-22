import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { MigrationFileError, MigrationHistoryError } from "../../src/migrate/file-errors.ts"
import { newestSnapshot, parseSnapshotFile, snapshotFile } from "../../src/migrate/snapshot-file.ts"
import type { SnapshotFile } from "../../src/migrate/snapshot-file.ts"
import { serializeSchema, stableJson } from "../../src/migrate/snapshot.ts"

const schema = serializeSchema({}, pgDialect())
const snapshot = (id: string, parent: string | null): SnapshotFile =>
  snapshotFile({ dialect: "pg", id, parent, files: { [`${id}_x.sql`]: "sha256:0" }, schema })
const [a, b, c] = ["20261218143000", "20261218143001", "20261218143002"]

describe("parseSnapshotFile", () => {
  const text = stableJson(snapshot(a, null))

  it("reads what was written", () => {
    expect(parseSnapshotFile("s", text, "pg")).toEqual(snapshot(a, null))
    expect(Object.keys(JSON.parse(text))).toEqual([
      "dialect",
      "files",
      "id",
      "parent",
      "schema",
      "version",
    ])
  })

  it.each<[string, string, string]>([
    [
      "another dialect",
      text.replace('"dialect": "pg"', '"dialect": "mysql"'),
      'snapshot for "mysql"',
    ],
    ["an unknown version", text.replace('"version": 1', '"version": 2'), "has version 2"],
    ["text that is not JSON", "<<<<<<< HEAD", "is not JSON"],
    ["a missing part", '{ "version": 1, "dialect": "pg" }', "lacks id"],
  ])("throws MigrationFileError for %s", (_name, value, message) => {
    expect(() => parseSnapshotFile("s.json", value, "pg")).toThrow(MigrationFileError)
    expect(() => parseSnapshotFile("s.json", value, "pg")).toThrow(message)
  })
})

describe("newestSnapshot", () => {
  it("follows the parents and not the ids", () => {
    expect(newestSnapshot([])).toBeUndefined()
    expect(newestSnapshot([snapshot(c, a), snapshot(a, null), snapshot(b, c)])?.id).toBe(b)
  })

  it("names both files that follow the same one", () => {
    const fork = [snapshot(a, null), snapshot(b, a), snapshot(c, a)]
    expect(() => newestSnapshot(fork)).toThrow(MigrationHistoryError)
    expect(() => newestSnapshot(fork)).toThrow(
      `migrations ${b}_x.sql and ${c}_x.sql both follow ${a}_x.sql; delete one and generate it again`,
    )
  })

  it("refuses a parent that is gone", () => {
    expect(() => newestSnapshot([snapshot(b, a)])).toThrow(MigrationFileError)
  })
})
