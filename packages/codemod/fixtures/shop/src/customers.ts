import type { DDLNode, SelectNode } from "sumak"
import { sum } from "sumak/pg"

import type { Db } from "./db.ts"
import type { Customer, NewCustomer } from "./schema.ts"

export const recent = (db: Db, since: Date) =>
  db
    .selectFrom("customers")
    .select("id", "full_name", "created_at")
    .where(({ customers }) => customers.created_at.gte(since))
    .orderBy("created_at", "DESC")
    .many()

export const spent = (db: Db) =>
  db
    .selectFrom("orders")
    .innerJoin("customers", ({ orders, customers }) => orders.customer_id.eq(customers.id))
    .select(({ orders, customers }) => ({
      full_name: customers.full_name,
      spent: sum(orders.total_cents),
    }))
    .groupBy(({ customers }) => customers.full_name)
    .many()

export const add = (db: Db, name: string) =>
  db.insertInto("customers").values({ full_name: name }).returning("id").one()

export const hasId = (customer: NewCustomer) => customer.id !== undefined

export const rename = (db: Db, id: number, full_name: string) =>
  db
    .update("customers")
    .set({ full_name })
    .where(({ customers }) => customers.id.eq(id))
    .exec()

export const greeting = (customer: Customer) => `Hello ${customer.full_name}`

export const isTable = (node: DDLNode) => node.type === "create_table"

export const tableOf = (node: SelectNode) => node.from

export function isDuplicate(error: { code?: string }): boolean {
  return error.code === "23505"
}
