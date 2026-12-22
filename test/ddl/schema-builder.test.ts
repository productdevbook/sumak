import { describe, expect, it } from "vitest"

import { compileDDL, ddl } from "../../src/ddl.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { serial, text, integer } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"

describe("CREATE TABLE", () => {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })

  it("basic CREATE TABLE", () => {
    const node = ddl(db)
      .createTable("users")
      .addColumn("id", "serial", (c) => c.primaryKey())
      .addColumn("name", "varchar(255)", (c) => c.notNull())
      .addColumn("email", "varchar", (c) => c.unique().notNull())
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("CREATE TABLE")
    expect(q.sql).toContain('"users"')
    expect(q.sql).toContain("PRIMARY KEY")
    expect(q.sql).toContain("NOT NULL")
    expect(q.sql).toContain("UNIQUE")
  })

  it("IF NOT EXISTS", () => {
    const node = ddl(db).createTable("users").ifNotExists().addColumn("id", "serial").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("IF NOT EXISTS")
  })

  it("TEMPORARY table", () => {
    const node = ddl(db).createTable("temp").temporary().addColumn("id", "integer").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("TEMPORARY")
  })

  it("DEFAULT value", () => {
    const node = ddl(db)
      .createTable("users")
      .addColumn("active", "boolean", (c) => c.defaultTo({ type: "literal", value: true }))
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("DEFAULT TRUE")
  })

  it("REFERENCES with ON DELETE CASCADE", () => {
    const node = ddl(db)
      .createTable("posts")
      .addColumn("user_id", "integer", (c) => c.references("users", "id").onDelete("CASCADE"))
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("REFERENCES")
    expect(q.sql).toContain("ON DELETE CASCADE")
  })

  it("table-level PRIMARY KEY constraint", () => {
    const node = ddl(db)
      .createTable("order_items")
      .addColumn("order_id", "integer")
      .addColumn("product_id", "integer")
      .addPrimaryKeyConstraint("pk_order_items", ["order_id", "product_id"])
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("CONSTRAINT")
    expect(q.sql).toContain("PRIMARY KEY")
  })

  it("UNIQUE constraint", () => {
    const node = ddl(db)
      .createTable("users")
      .addColumn("email", "varchar")
      .addUniqueConstraint("uq_email", ["email"])
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("UNIQUE")
  })

  it("FOREIGN KEY constraint", () => {
    const node = ddl(db)
      .createTable("posts")
      .addColumn("user_id", "integer")
      .addForeignKeyConstraint("fk_user", ["user_id"], "users", ["id"], (fk) =>
        fk.onDelete("CASCADE").onUpdate("NO ACTION"),
      )
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("FOREIGN KEY")
    expect(q.sql).toContain("REFERENCES")
    expect(q.sql).toContain("ON DELETE CASCADE")
    expect(q.sql).toContain("ON UPDATE NO ACTION")
  })

  it("MySQL dialect", () => {
    const mydb = sumak({ dialect: mysqlDialect(), schema: defineSchema({ tables: {} }) })
    const node = ddl(mydb)
      .createTable("users")
      .addColumn("id", "integer", (c) => c.primaryKey().autoIncrement())
      .build()
    const q = compileDDL(mydb, node)
    expect(q.sql).toContain("AUTO_INCREMENT")
  })
})

describe("ALTER TABLE", () => {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })

  it("ADD COLUMN", () => {
    const node = ddl(db)
      .alterTable("users")
      .addColumn("age", "integer", (c) => c.notNull())
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("ALTER TABLE")
    expect(q.sql).toContain("ADD COLUMN")
    expect(q.sql).toContain("NOT NULL")
  })

  it("DROP COLUMN", () => {
    const node = ddl(db).alterTable("users").dropColumn("age").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("DROP COLUMN")
  })

  it("RENAME COLUMN", () => {
    const node = ddl(db).alterTable("users").renameColumn("name", "full_name").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("RENAME COLUMN")
  })

  it("RENAME TABLE", () => {
    const node = ddl(db).alterTable("users").renameTo("people").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("RENAME TO")
  })

  it("ALTER COLUMN SET NOT NULL", () => {
    const node = ddl(db).alterTable("users").alterColumn("name", { type: "set_not_null" }).build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("SET NOT NULL")
  })

  it("ALTER COLUMN DROP DEFAULT", () => {
    const node = ddl(db).alterTable("users").alterColumn("active", { type: "drop_default" }).build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("DROP DEFAULT")
  })

  it("ALTER COLUMN SET DATA TYPE", () => {
    const node = ddl(db)
      .alterTable("users")
      .alterColumn("age", { type: "set_data_type", dataType: "bigint" })
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("SET DATA TYPE bigint")
  })
})

describe("CREATE INDEX", () => {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })

  it("basic index", () => {
    const node = ddl(db).createIndex("idx_users_name").on("users").column("name").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("CREATE INDEX")
    expect(q.sql).toContain('"idx_users_name"')
    expect(q.sql).toContain("ON")
    expect(q.sql).toContain('"name"')
  })

  it("UNIQUE index", () => {
    const node = ddl(db).createIndex("uq_email").unique().on("users").column("email").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("CREATE UNIQUE INDEX")
  })

  it("IF NOT EXISTS", () => {
    const node = ddl(db).createIndex("idx_test").ifNotExists().on("users").column("name").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("IF NOT EXISTS")
  })

  it("USING method", () => {
    const node = ddl(db).createIndex("idx_tags").on("posts").column("tags").using("gin").build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("USING gin")
  })

  it("multi-column index with direction", () => {
    const node = ddl(db)
      .createIndex("idx_multi")
      .on("users")
      .column("last_name", "ASC")
      .column("first_name", "DESC")
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("ASC")
    expect(q.sql).toContain("DESC")
  })

  it("partial index with WHERE", () => {
    const node = ddl(db)
      .createIndex("idx_active")
      .on("users")
      .column("email")
      .where({ type: "raw", sql: "active = true", params: [] })
      .build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("WHERE active = true")
  })
})

describe("DROP operations", () => {
  const db = sumak({ dialect: pgDialect(), schema: defineSchema({ tables: {} }) })

  it("DROP TABLE", () => {
    const q = compileDDL(db, ddl(db).dropTable("users").build())
    expect(q.sql).toBe('DROP TABLE "users"')
  })

  it("DROP TABLE IF EXISTS CASCADE", () => {
    const q = compileDDL(db, ddl(db).dropTable("users").ifExists().cascade().build())
    expect(q.sql).toContain("IF EXISTS")
    expect(q.sql).toContain("CASCADE")
  })

  it("DROP INDEX", () => {
    const q = compileDDL(db, ddl(db).dropIndex("idx_name").build())
    expect(q.sql).toContain("DROP INDEX")
  })

  it("DROP INDEX IF EXISTS", () => {
    const q = compileDDL(db, ddl(db).dropIndex("idx_name").ifExists().build())
    expect(q.sql).toContain("IF EXISTS")
  })

  it("DROP VIEW", () => {
    const q = compileDDL(db, ddl(db).dropView("my_view").build())
    expect(q.sql).toContain("DROP VIEW")
  })

  it("DROP MATERIALIZED VIEW", () => {
    const q = compileDDL(db, ddl(db).dropView("my_view").materialized().ifExists().build())
    expect(q.sql).toContain("DROP MATERIALIZED VIEW")
    expect(q.sql).toContain("IF EXISTS")
  })
})

describe("CREATE VIEW", () => {
  const db = sumak({
    dialect: pgDialect(),
    schema: defineSchema({
      tables: { users: { id: serial().primaryKey(), name: text().notNull() } },
    }),
  })
  const activeSelect = db.selectFrom("users").select("id", "name").build()

  it("basic view", () => {
    const node = ddl(db).createView("active_users").asSelect(activeSelect).build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("CREATE VIEW")
    expect(q.sql).toContain('"active_users"')
    expect(q.sql).toContain("SELECT")
    expect(q.sql).toContain('"users"')
  })

  it("OR REPLACE", () => {
    const node = ddl(db).createView("my_view").orReplace().asSelect(activeSelect).build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("OR REPLACE")
  })

  it("MATERIALIZED", () => {
    const node = ddl(db).createView("stats").materialized().asSelect(activeSelect).build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain("MATERIALIZED VIEW")
  })

  it("with column list", () => {
    const node = ddl(db).createView("my_view").columns("id", "name").asSelect(activeSelect).build()
    const q = compileDDL(db, node)
    expect(q.sql).toContain('("id", "name")')
  })

  it("throws with a helpful error if AS SELECT is missing", () => {
    const node = ddl(db).createView("broken").build()
    expect(() => compileDDL(db, node)).toThrow(/AS SELECT/)
  })
})

describe("DDL CREATE TABLE AS SELECT merges SELECT params", () => {
  it("params from the inner SELECT survive into the compiled DDL", () => {
    const db = sumak({
      dialect: pgDialect(),
      schema: defineSchema({
        tables: {
          users: {
            id: serial().primaryKey(),
            age: integer(),
          },
        },
      }),
    })
    const asSelect = db
      .selectFrom("users")
      .where(({ users }) => users.age.gt(18))
      .select("id")
      .build()
    const base = ddl(db).createTable("adults").addColumn("id", "integer").build()
    const node = { ...base, asSelect }
    const r = compileDDL(db, node)
    expect(r.sql).toContain("CREATE TABLE")
    expect(r.params).toEqual([18])
  })
})
