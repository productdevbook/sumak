import { describe, expect, it } from "vitest"

import {
  columnConstraintName,
  oldEnumName,
  primaryKeyName,
} from "../../src/utils/constraint-name.ts"

const bytes = (text: string) => new TextEncoder().encode(text).length

describe("columnConstraintName", () => {
  it("is table_column_suffix while it fits 63 bytes", () => {
    expect(columnConstraintName("users", "email", "unique")).toBe("users_email_key")
    expect(columnConstraintName("posts", "age", "check")).toBe("posts_age_check")
    expect(columnConstraintName("posts", "authorId", "foreign_key")).toBe("posts_authorId_fkey")
    const exact = columnConstraintName("a".repeat(30), "b".repeat(28), "unique")
    expect(exact).toHaveLength(63)
    expect(exact).toBe(`${"a".repeat(30)}_${"b".repeat(28)}_key`)
  })

  it("becomes a 54-byte prefix, an underscore and 8 hex digits past 63 bytes, the same every time", () => {
    const long = columnConstraintName("a".repeat(40), "b".repeat(40), "unique")
    expect(long).toMatch(/^a{40}_b{13}_[0-9a-f]{8}$/)
    expect(long).toHaveLength(63)
    expect(columnConstraintName("a".repeat(40), "b".repeat(40), "unique")).toBe(long)
    expect(columnConstraintName("a".repeat(40), "b".repeat(40), "check")).not.toBe(long)
    expect(columnConstraintName("a".repeat(40), "c".repeat(40), "unique")).not.toBe(long)
  })

  it("keeps the 0.3 name of an ASCII name", () => {
    expect(columnConstraintName("a".repeat(40), "b".repeat(40), "unique")).toBe(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_bbbbbbbbbbbbb_ff5fb782",
    )
  })

  it("counts UTF-8 bytes: a 30-character Turkish table name is cut by bytes", () => {
    const table = "çalışanların_özlük_bilgileri_"
    const column = "doğum_tarihi_ve_yeri_bilgisi"
    const whole = `${table}_${column}_key`
    expect(whole.length).toBeLessThanOrEqual(63)
    expect(bytes(whole)).toBeGreaterThan(63)
    const name = columnConstraintName(table, column, "unique")
    expect(bytes(name)).toBeLessThanOrEqual(63)
    expect(name).toMatch(/_[0-9a-f]{8}$/)
    expect(name.startsWith("çalışanların_özlük_bilgileri_")).toBe(true)
    expect(bytes(name.slice(0, -9))).toBeLessThanOrEqual(54)
  })

  it("a name of at most 63 UTF-16 units but more than 63 bytes is shortened", () => {
    const table = "ç".repeat(30)
    const whole = `${table}_ad_key`
    expect(whole.length).toBeLessThanOrEqual(63)
    expect(bytes(whole)).toBeGreaterThan(63)
    const name = columnConstraintName(table, "ad", "unique")
    expect(bytes(name)).toBeLessThanOrEqual(63)
    expect(name).not.toBe(whole)
  })

  it("never cuts inside a character", () => {
    const name = columnConstraintName("😀".repeat(20), "kolon", "unique")
    expect(bytes(name)).toBeLessThanOrEqual(63)
    expect(name).not.toContain("\uFFFD")
    expect(name.slice(0, -9)).toBe("😀".repeat(13))
  })
})

describe("primaryKeyName and oldEnumName", () => {
  it("add their suffix and stay within 63 bytes", () => {
    expect(primaryKeyName("users")).toBe("users_pkey")
    expect(oldEnumName("mood")).toBe("mood__sumak_old")
    for (const name of [primaryKeyName("a".repeat(63)), oldEnumName("a".repeat(63))]) {
      expect(bytes(name)).toBeLessThanOrEqual(63)
      expect(name).toMatch(/_[0-9a-f]{8}$/)
    }
  })
})
