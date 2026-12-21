import { describe, expect, it } from "vitest"

import { MigrationChecksumError, MigrationFileError } from "../../src/migrate/file-errors.ts"
import {
  checksumOf,
  parseFiles,
  prefixChecksum,
  replacedIds,
  sumErrors,
  sumText,
} from "../../src/migrate/files.ts"

const A = "20261218143000_a.sql"
const B = "20261218143001_b.sql"
const files = [
  { name: B, sql: "SELECT 2;\n" },
  { name: A, sql: "SELECT 1;\n" },
]

describe("checksumOf", () => {
  it("is the sha256 of the text", async () => {
    expect(await checksumOf("abc")).toBe(
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    )
  })

  it("is the same for a CRLF copy and for one with a BOM", async () => {
    const lf = await checksumOf("SELECT 1;\nSELECT 'ü';\n")
    expect(await checksumOf("SELECT 1;\r\nSELECT 'ü';\r\n")).toBe(lf)
    expect(await checksumOf("\uFEFFSELECT 1;\nSELECT 'ü';\n")).toBe(lf)
  })
})

describe("parseFiles", () => {
  it("sorts by id and leaves the sum file out", async () => {
    const parsed = await parseFiles([...files, { name: "sumak.sum", sql: "" }])
    expect(parsed.map((f) => [f.id, f.name])).toEqual([
      ["20261218143000", A],
      ["20261218143001", B],
    ])
  })

  it.each(["1_a.sql", "20261218143000-a.sql", "20261218143000_Add.sql", "20261218143000_.sql"])(
    "refuses the name %s",
    async (name) => {
      await expect(parseFiles([{ name, sql: "" }])).rejects.toBeInstanceOf(MigrationFileError)
    },
  )

  it("refuses two files with one id", async () => {
    await expect(
      parseFiles([
        { name: "20261218143000_a.sql", sql: "" },
        { name: "20261218143000_b.sql", sql: "" },
      ]),
    ).rejects.toThrow("20261218143000_b.sql: has the same id as 20261218143000_a.sql")
  })
})

describe("replacedIds", () => {
  const squashed = {
    name: B,
    sql: "-- sumak:baseline\n-- sumak:replaces 20261218143000 20261218143001\nSELECT 1;\n",
  }

  it("are the ids of the header, and none without it", async () => {
    const [a] = await parseFiles([files[1]!])
    const [b] = await parseFiles([squashed])
    expect(replacedIds(a!)).toEqual([])
    expect(replacedIds(b!)).toEqual(["20261218143000", "20261218143001"])
  })

  it("refuses a replaced file that is still there", async () => {
    await expect(parseFiles([files[1]!, squashed])).rejects.toThrow(
      `${B}: replaces ${A}, which is still there`,
    )
  })
})

describe("prefixChecksum", () => {
  const parse = async (sql: string) => (await parseFiles([{ name: A, sql }]))[0]!
  const [one, two] = ["-- sumak:statement\nSELECT 1;\n", "-- sumak:statement\nSELECT 2;\n"]

  it("covers the statements before the given one only", async () => {
    const before = await prefixChecksum(await parse(one + two), 1)
    expect(await prefixChecksum(await parse(one + two.replace("2", "3")), 1)).toBe(before)
    expect(await prefixChecksum(await parse(one), 1)).toBe(before)
    expect(await prefixChecksum(await parse(one.replace("1", "9") + two), 1)).not.toBe(before)
  })

  it("is the same when the next statement is commented out", async () => {
    for (const [ran, next] of [
      [one, two],
      ["SELECT 1;\n", "SELECT 2;\n"],
    ] as const) {
      const before = await prefixChecksum(await parse(ran + next), 1)
      const without = next.replace("SELECT 2", "-- SELECT 2")
      expect(await prefixChecksum(await parse(ran + without), 1)).toBe(before)
      expect(await prefixChecksum(await parse(ran + without + next), 1)).toBe(before)
    }
  })

  it("works without markers too", async () => {
    const before = await prefixChecksum(await parse("SELECT 1;\nSELECT 2;\n"), 1)
    expect(await prefixChecksum(await parse("SELECT 1;\n"), 1)).toBe(before)
    expect(await prefixChecksum(await parse("SELECT 1;\nSELECT 3;"), 1)).toBe(before)
  })
})

describe("sumak.sum", () => {
  it("has a header, a dir line and one sorted line per file", async () => {
    const parsed = await parseFiles(files)
    const [a, b] = parsed.map((f) => f.checksum)
    const lines = `${A} ${a}\n${B} ${b}\n`
    expect(await sumText(parsed.toReversed())).toBe(
      `sumak.sum 1\ndir ${await checksumOf(lines)}\n${lines}`,
    )
  })

  it("names each file that differs, is new or is gone", async () => {
    const sum = await sumText(await parseFiles(files))
    expect(await sumErrors(await parseFiles(files), sum)).toEqual([])
    expect(await sumErrors(await parseFiles(files), sum.replaceAll("\n", "\r\n"))).toEqual([])

    const changed = await parseFiles([
      { name: A, sql: "SELECT 9;\n" },
      { name: "20261218143002_c.sql", sql: "" },
    ])
    const errors = await sumErrors(changed, sum)
    expect(errors.map((e) => e.message)).toEqual([
      `checksum mismatch: ${A} differs from sumak.sum; run sumak migrate hash`,
      `checksum mismatch: ${B} differs from sumak.sum; run sumak migrate hash`,
      "checksum mismatch: 20261218143002_c.sql differs from sumak.sum; run sumak migrate hash",
    ])
    expect(errors[0]).toBeInstanceOf(MigrationChecksumError)
  })

  it("finds lines that were merged by hand under an old dir line", async () => {
    const [first] = await parseFiles(files)
    const old = await sumText([first!])
    const merged = old + (await sumText(await parseFiles(files))).split("\n").at(-2)! + "\n"
    expect((await sumErrors(await parseFiles(files), merged)).map((e) => e.file)).toEqual([
      "sumak.sum",
    ])
  })

  it("throws for a text that is no sum file", async () => {
    await expect(sumErrors([], "")).rejects.toBeInstanceOf(MigrationFileError)
    await expect(sumErrors([], "sumak.sum 2\ndir x\n")).rejects.toBeInstanceOf(MigrationFileError)
    await expect(sumErrors([], "sumak.sum 1\ndir x\n<<<<<<< HEAD\n")).rejects.toBeInstanceOf(
      MigrationFileError,
    )
  })
})
