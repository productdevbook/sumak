import {
  bigint,
  boolean,
  bytea,
  char,
  date,
  integer,
  jsonb,
  numeric,
  serial,
  text,
  timestamptz,
  uuid,
} from "../../src/schema/column.ts"
import { defineSchema } from "../../src/schema/define-schema.ts"
import { namedEnum } from "../../src/schema/named-enum.ts"

const mood = namedEnum("mood", ["calm", "loud"])

export const schema = defineSchema({
  enums: [mood],
  tables: {
    users: {
      id: serial().primaryKey(),
      fullName: text().notNull().name("full_name"),
      active: boolean().notNull(),
      age: integer(),
      mood: mood.column(),
      balance: numeric(10, 2),
      points: bigint(),
      token: uuid(),
      joined: timestamptz(),
      born: date(),
      data: jsonb<{ theme: string }>(),
      raw: bytea(),
      code: char(4),
    },
    orders: {
      id: serial().primaryKey(),
      userId: integer().notNull().name("user_id"),
      total: integer().notNull(),
      note: text(),
    },
  },
}).views(({ db }) => ({
  people: db.selectFrom("users").select("id", "age"),
}))
