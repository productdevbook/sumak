import { describe, expect, it } from "vitest"

import { notesOf, rewriteFile } from "./rewrite.ts"

describe("export * from sumak/schema", () => {
  it("is export * from sumak", () => {
    expect(rewriteFile('export * from "sumak/schema"\n')).toBe('export * from "sumak"\n')
  })

  it("is left and reported next to the export * of another module", () => {
    const code = 'export * from "./sql.ts"\nexport * from "sumak/schema"\n'
    expect(rewriteFile(code)).toBe(code)
    expect(notesOf(code)).toEqual(["2 #entries-and-names"])
  })
})

describe("sumak/schema", () => {
  it("is sumak in every form of an import", () => {
    expect(
      rewriteFile(`import { serial } from "sumak/schema"
import type { ColumnType } from 'sumak/schema'
import * as s from "sumak/schema";
export { text } from "sumak/schema"
export * from "sumak/schema"
type T = import("sumak/schema").ColumnType<string>
const lazy = () => import("sumak/schema")
const other = "sumak/schema"
`),
    ).toBe(`import { serial } from "sumak"
import type { ColumnType } from 'sumak'
import * as s from "sumak";
export { text } from "sumak"
export * from "sumak"
type T = import("sumak").ColumnType<string>
const lazy = () => import("sumak")
const other = "sumak/schema"
`)
  })

  it("is sumak in require()", () => {
    expect(rewriteFile(`const { serial } = require("sumak/schema")\n`)).toBe(
      `const { serial } = require("sumak")\n`,
    )
  })
})

describe("renamed types", () => {
  it("are renamed with their uses", () => {
    expect(
      rewriteFile(`import type { Insertable, Selectable, Updateable } from "sumak"
type User = Selectable<Users>
interface Draft extends Insertable<Users> {}
const change = (id: number, patch: Updateable<Users>): Selectable<Users>[] => []
`),
    ).toBe(`import type { InferInsertModel, InferSelectModel, InferUpdateModel } from "sumak"
type User = InferSelectModel<Users>
interface Draft extends InferInsertModel<Users> {}
const change = (id: number, patch: InferUpdateModel<Users>): InferSelectModel<Users>[] => []
`)
  })

  it("keep their local name when the file has another", () => {
    expect(
      rewriteFile(`import { type Selectable as Row } from "sumak/schema"
type User = Row<Users>
`),
    ).toBe(`import { type InferSelectModel as Row } from "sumak"
type User = Row<Users>
`)
  })

  it("keep the old name as an alias when the new one is in the file", () => {
    expect(
      rewriteFile(`import type { InferSelectModel, Selectable } from "sumak"
type Both = [InferSelectModel<Users>, Selectable<Users>]
`),
    ).toBe(`import type { InferSelectModel, InferSelectModel as Selectable } from "sumak"
type Both = [InferSelectModel<Users>, Selectable<Users>]
`)
  })

  it("keep the old name as an alias when something else has it", () => {
    expect(
      rewriteFile(`import type { Selectable } from "sumak"
type Row<Selectable> = Selectable
export type User = Selectable<Users>
`),
    ).toBe(`import type { InferSelectModel as Selectable } from "sumak"
type Row<Selectable> = Selectable
export type User = Selectable<Users>
`)
  })

  it("are renamed in re-exports, namespaces and import types", () => {
    expect(
      rewriteFile(`import type * as s from "sumak"
export type { Selectable, Insertable as New } from "sumak"
type A = s.Selectable<Users>
type B = import("sumak").Updateable<Users>
`),
    ).toBe(`import type * as s from "sumak"
export type { InferSelectModel as Selectable, InferInsertModel as New } from "sumak"
type A = s.InferSelectModel<Users>
type B = import("sumak").InferUpdateModel<Users>
`)
  })

  it("are left alone when another module exports them", () => {
    const kysely = `import type { Selectable } from "kysely"
export type User = Selectable<Users>
`
    expect(rewriteFile(kysely)).toBe(kysely)
  })

  it("SumakConfig is CliConfig from sumak/cli, and stays SumakConfig from sumak", () => {
    expect(
      rewriteFile(`import type { SumakConfig as Options } from "sumak"
import type { SumakConfig } from "sumak/cli"
export const dialect: SumakConfig["dialect"] = "pg"
export type App = Options<never>
`),
    ).toBe(`import type { SumakConfig as Options } from "sumak"
import type { CliConfig } from "sumak/cli"
export const dialect: CliConfig["dialect"] = "pg"
export type App = Options<never>
`)
  })
})

describe("DDLNode", () => {
  it("comes from sumak/ddl", () => {
    expect(rewriteFile(`import type { DDLNode } from "sumak"\n`)).toBe(
      `import type { DDLNode } from "sumak/ddl"\n`,
    )
  })

  it("gets an import of its own next to other names", () => {
    expect(
      rewriteFile(`import { sumak, type DDLNode as Ddl } from 'sumak';
export type { DDLNode, SelectNode } from 'sumak';
`),
    ).toBe(`import { sumak } from 'sumak';
import type { DDLNode as Ddl } from 'sumak/ddl';
export type { SelectNode } from 'sumak';
export type { DDLNode } from 'sumak/ddl';
`)
  })
})
