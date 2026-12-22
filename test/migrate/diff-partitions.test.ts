import { describe, expect, it } from "vitest"

import { pgDialect } from "../../src/dialect/pg.ts"
import { InvalidMigrationPlanError } from "../../src/errors.ts"
import { DestructiveMigrationError, diffSchemas } from "../../src/migrate/diff.ts"
import type { DiffOptions } from "../../src/migrate/diff.ts"
import { planMigration } from "../../src/migrate/runner.ts"
import { serializeSchema } from "../../src/migrate/snapshot.ts"
import { integer, text } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { defineTable } from "../../src/schema/table.ts"
import type { PartitionBy, PartitionDef, TableOptions } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"

const make = (
  partitions?: Record<string, PartitionDef>,
  partitionBy: PartitionBy | undefined = { range: ["id"] },
  more: TableOptions = {},
  column = "id",
) =>
  defineSchema({
    tables: {
      events: defineTable("events", { [column]: integer().notNull(), note: text() }, {
        ...more,
        ...(partitionBy === undefined ? {} : { partitionBy }),
        ...(partitions === undefined ? {} : { partitions }),
      } as {}),
    },
  })

const db = sumak({ dialect: pgDialect(), schema: make() })
type Side = ReturnType<typeof make>
const steps = (before: Side, after: Side, options: DiffOptions = {}): string[] =>
  planMigration(db, before, after, options).steps.map((s) => s.sql)

const a: PartitionDef = { from: 0, to: 10 }
const b: PartitionDef = { from: 10, to: 20 }

describe("the diff of partitions", () => {
  it("creates the table with its partitions", () => {
    expect(planMigration(db, {}, make({ a, b })).steps.map((s) => s.sql)).toEqual([
      'CREATE TABLE "events" ("id" integer NOT NULL, "note" text) PARTITION BY RANGE ("id")',
      'CREATE TABLE "a" PARTITION OF "events" FOR VALUES FROM (0) TO (10)',
      'CREATE TABLE "b" PARTITION OF "events" FOR VALUES FROM (10) TO (20)',
    ])
  })

  it("adds a new one and changes nothing when nothing changed", () => {
    expect(steps(make({ a }), make({ a, b }))).toEqual([
      'CREATE TABLE "b" PARTITION OF "events" FOR VALUES FROM (10) TO (20)',
    ])
    expect(steps(make({ a, b }), make({ b: { ...b }, a: { ...a } }))).toEqual([])
    expect(steps(make({ a: { from: [0], to: 10 } }), make({ a }))).toEqual([])
  })

  it("drops one only when it is allowed to", () => {
    expect(() => diffSchemas(make({ a, b }), make({ b }))).toThrow(DestructiveMigrationError)
    expect(() => diffSchemas(make({ a, b }), make({ b }))).toThrow("DROP TABLE a")
    expect(steps(make({ a, b }), make({ b }), { allowDestructive: true })).toEqual([
      'DROP TABLE IF EXISTS "a"',
    ])
    expect(steps(make({ a, b }), make({ b }), { allowDestructive: "ignore" })).toEqual([])
  })

  it("detaches every one with other bounds before it attaches them", () => {
    expect(
      steps(
        make({ a, b }),
        make({ a: { from: 0, to: 5 }, b: { from: 5, to: 20 }, c: { from: 20 } }),
      ),
    ).toEqual([
      'ALTER TABLE "events" DETACH PARTITION "a"',
      'ALTER TABLE "events" DETACH PARTITION "b"',
      'ALTER TABLE "events" ATTACH PARTITION "a" FOR VALUES FROM (0) TO (5)',
      'ALTER TABLE "events" ATTACH PARTITION "b" FOR VALUES FROM (5) TO (20)',
      'CREATE TABLE "c" PARTITION OF "events" FOR VALUES FROM (20) TO (MAXVALUE)',
    ])
  })

  it("leaves partitions alone that one side does not list; {} lists none", () => {
    expect(steps(make({ a, b }), make())).toEqual([])
    expect(steps(make(), make({ a }))).toEqual([])
    expect(steps(make({ a }), make({}), { allowDestructive: true })).toEqual([
      'DROP TABLE IF EXISTS "a"',
    ])
  })

  it("refuses another key, a key where none was and none where one was", () => {
    const plain = defineSchema({
      tables: { events: { id: integer().notNull(), note: text() } },
    }) as unknown as Side
    for (const [from, to, words] of [
      [make(), make(undefined, { range: ["note"] }), 'from range ("id") to range ("note")'],
      [make(), make(undefined, { hash: ["id"] }), 'from range ("id") to hash ("id")'],
      [plain, make(), 'from no partitions to range ("id")'],
      [make(), plain, 'from range ("id") to no partitions'],
    ] as const) {
      expect(() => diffSchemas(from, to)).toThrow(InvalidMigrationPlanError)
      expect(() => diffSchemas(from, to)).toThrow(words)
    }
  })

  it("follows a renamed key column", () => {
    expect(
      steps(make({ a }), make({ a }, { range: ["seq"] }, {}, "seq"), {
        renames: { columns: { "events.id": "seq" } },
      }),
    ).toEqual(['ALTER TABLE "events" RENAME COLUMN "id" TO "seq"'])
  })

  it("builds the index of a partitioned table plainly, also when it is asked for concurrently", () => {
    const indexed: TableOptions = {
      indexes: [{ name: "events_note", columns: ["note"], concurrently: true }],
    }
    expect(
      steps(make({ a }), make({ a }, undefined, indexed), { concurrentIndexes: true }),
    ).toEqual(['CREATE INDEX "events_note" ON "events" ("note")'])
  })

  it("compares a snapshot, whose values are JSON", () => {
    const whole = make({ a: { from: 0n, to: null }, d: "default" })
    const stored = JSON.parse(JSON.stringify(serializeSchema(whole, pgDialect())))
    expect(stored.tables.events.partitions).toEqual({
      a: { from: ["0"], to: [{ value: "MAXVALUE" }] },
      d: "default",
    })
    expect(diffSchemas(stored, whole, { dialect: pgDialect() })).toEqual([])
    expect(
      diffSchemas(stored, make({ d: "default" }), { dialect: pgDialect(), allowDestructive: true }),
    ).toHaveLength(1)
  })
})
