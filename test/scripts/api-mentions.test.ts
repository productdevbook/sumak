import { describe, expect, it } from "vitest"

import {
  listedUnexported,
  newlyUnexported,
  renderUnexported,
  unexportedMentions,
} from "../../scripts/api-mentions.ts"
import type { ReportedExport } from "../../scripts/api-mentions.ts"

const FILES: Record<string, string> = {
  "dist/query/select.d.mts": `import { Gate as Gated, Shown } from "./gate.mjs"
import { Codec } from "../schema/index.mjs"
import { Pool } from "pg"
type Fresh = string
declare class Select {}
`,
  "dist/query/gate.d.mts": `type Gate<D> = D
interface Shown {}
export { Gate, Shown }
`,
  "dist/schema/index.d.mts": `export { type Codec } from "./codec.mjs"`,
  "dist/schema/codec.d.mts": `export interface Codec {}`,
}

const exportOf = (name: string, text: string, over: Partial<ReportedExport> = {}) => ({
  name,
  declaredAs: name,
  site: "dist/query/select.d.mts",
  stability: "stable",
  text,
  ...over,
})

const mentions = (...exports: ReportedExport[]) =>
  unexportedMentions(exports, (file) => {
    const text = FILES[file]
    if (text === undefined) throw new Error(`no ${file}`)
    return text
  })

describe("types a stable export mentions", () => {
  it("are found in the same file, through an import and through a re-export", () => {
    const text = "declare class Select { a(this: Gated<1>, f: Fresh, c: Codec): Shown }"
    const shown = exportOf("Shown", "interface Shown {}", { site: "dist/query/gate.d.mts" })
    expect(mentions(exportOf("Select", text), shown)).toEqual([
      { type: "dist/query/gate.d.mts#Gate", mentionedBy: ["Select"] },
      { type: "dist/query/select.d.mts#Fresh", mentionedBy: ["Select"] },
      { type: "dist/schema/codec.d.mts#Codec", mentionedBy: ["Select"] },
    ])
  })

  it("are found in an inline import", () => {
    const text = 'declare const a: import("./gate.mjs").Shown'
    expect(mentions(exportOf("a", text))).toEqual([
      { type: "dist/query/gate.d.mts#Shown", mentionedBy: ["a"] },
    ])
  })

  it("leave out comments, strings, members, other packages and type parameters", () => {
    const text = `/** Fresh */
declare class Select<T> { a: "Fresh"; b: Pool; c: T; d: typeof x.Fresh }`
    expect(mentions(exportOf("Select", text))).toEqual([])
  })

  it("count for an export under another name, and not for an experimental one", () => {
    const text = "declare class Select { a: Gated<1> }"
    const gate = exportOf("Guard", "type Gate<D> = D", {
      declaredAs: "Gate",
      site: "dist/query/gate.d.mts",
      stability: "experimental",
    })
    expect(mentions(exportOf("Select", text), gate)).toEqual([])
    expect(mentions(exportOf("Select", text, { stability: "experimental" }))).toEqual([])
  })

  it("fail when they are not on the list, which reads back what was written", () => {
    const found = mentions(exportOf("Select", "declare class Select { a: Gated<Fresh> }"))
    const text = renderUnexported(found)
    expect(newlyUnexported(found, listedUnexported(text))).toEqual([])
    expect(newlyUnexported(found, listedUnexported(renderUnexported(found.slice(1))))).toEqual([
      "Gate (dist/query/gate.d.mts) is mentioned by Select, and no entry exports it",
    ])
  })
})
