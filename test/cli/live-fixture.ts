import { col, eq, fn, lit } from "../../src/ast/expression.ts"
import { typedCol } from "../../src/ast/typed-expression.ts"
import { createView } from "../../src/builder/ddl/create-view.ts"
import { createFunction } from "../../src/builder/ddl/function.ts"
import { triggerScope } from "../../src/builder/ddl/plpgsql.ts"
import { createPolicy } from "../../src/builder/ddl/policy.ts"
import { createTrigger } from "../../src/builder/ddl/trigger.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqlFn } from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { integer, serial, text, timestamp } from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"
import { defineTable } from "../../src/schema/table.ts"
import { sumak } from "../../src/sumak.ts"
import { typedEq } from "../helpers/typed-expression.ts"

export interface Variant {
  enumValues?: [string, ...string[]]
  scoreDefault?: number
  checkMin?: number
  fkOnDelete?: "CASCADE" | "SET NULL" | "NO ACTION"
  indexUnique?: boolean
  viewMin?: number
  settingKey?: string
  rejectBlank?: boolean
  triggerBefore?: boolean
  rls?: "enable" | "force"
  policyOpen?: boolean
}

const tablesFor = (v: Variant) => {
  const role = namedEnum("lcl_role", v.enumValues ?? ["member", "admin"])
  return {
    role,
    tables: {
      lcl_users: {
        id: serial().primaryKey(),
        name: text().notNull(),
        role: role.column().notNull().defaultTo("member"),
        score: integer()
          .notNull()
          .defaultTo(v.scoreDefault ?? 0),
        created_at: timestamp()
          .notNull()
          .defaultTo(sql`CURRENT_TIMESTAMP`),
      },
      lcl_audit: { id: serial().primaryKey(), item: text().notNull() },
      lcl_orders: defineTable(
        "lcl_orders",
        {
          order_no: integer().notNull(),
          line_no: integer().notNull(),
          qty: integer().notNull(),
          user_id: integer().notNull(),
        },
        {
          constraints: {
            primaryKey: ["order_no", "line_no"],
            uniques: [["order_no", "user_id", "qty"]],
            checks: [
              { name: "lcl_qty_ck", expression: `qty > ${v.checkMin ?? 0}` },
              { expression: "line_no > 0" },
            ],
            foreignKeys: [
              {
                name: "lcl_orders_user_fk",
                columns: ["user_id"],
                references: { table: "lcl_users", columns: ["id"] },
                onDelete: v.fkOnDelete ?? "CASCADE",
              },
            ],
          },
          indexes: [
            { name: "lcl_orders_user_idx", columns: ["user_id"], unique: v.indexUnique ?? false },
          ],
        },
      ),
    },
  }
}

export function buildSchema(v: Variant = {}) {
  const { role, tables } = tablesFor(v)
  const probe = sumak({ dialect: pgDialect(), schema: defineSchema({ tables, enums: [role] }) })
  const scope = triggerScope<{ id: number; name: string }>(["id", "name"])

  const me = createFunction("lcl_me")
    .returns("text")
    .languageSql()
    .stable()
    .body(() => sqlFn("current_setting", sql.lit(v.settingKey ?? "app.user")))
    .build()

  const audit = createFunction("lcl_audit_user")
    .returns("trigger")
    .plpgsql((b) => {
      if (v.rejectBlank) {
        b.if(typedEq(scope.new.name, sql.lit("")), (t) =>
          t.raise("exception", "name must not be blank"),
        )
      }
      b.exec(probe.insertInto("lcl_audit").values({ item: scope.new.name }))
      b.return(typedCol("new"))
    })
    .buildNode()

  const trigger = createTrigger("lcl_users_audit")
  const timed = v.triggerBefore === false ? trigger.after("INSERT") : trigger.before("INSERT")

  const view = createView("lcl_big_orders")
    .asSelect(
      probe
        .selectFrom("lcl_orders")
        .select("order_no")
        .where(() => sql.unsafe<boolean>(`qty > ${v.viewMin ?? 5}`))
        .build(),
    )
    .build()

  const policy = createPolicy("lcl_own")
    .on("lcl_users")
    .for("SELECT")
    .using(v.policyOpen ? lit(true) : eq(col("name"), fn("lcl_me", [])))
    .build()

  return defineSchema({
    tables,
    enums: [role],
    views: { lcl_big_orders: view },
    functions: [me, audit],
    triggers: [timed.forEachRow().executeFunction("lcl_audit_user").on("lcl_users").build()],
    rls: { lcl_users: v.rls ?? "force" },
    policies: [policy],
  })
}
