import { describe, expect, it } from "vitest"

import { frame, MessageReader } from "../../src/sql/framing.ts"
import { isNode, nodesOf, parseNodeTree, queryOf } from "../../src/sql/pg/node-tree.ts"

describe("PostgreSQL's node text", () => {
  it("is nodes, lists, words and nothing", () => {
    const tree = parseNodeTree("({QUERY :a <> :b (b 3) :c {VAR :no 1} :d (o 1 2) :e {X}})")
    const query = queryOf(tree)!
    expect(query.node).toBe("QUERY")
    expect(query.fields.get("a")).toBeNull()
    expect(query.fields.get("b")).toEqual(["b", "3"])
    expect(query.fields.get("d")).toEqual(["o", "1", "2"])
    const variable = query.fields.get("c")
    expect(isNode(variable) && variable.fields.get("no")).toBe("1")
  })

  it("keeps a name that looks like syntax", () => {
    const tree = parseNodeTree(String.raw`({T :name a\ \(b\)\ :c :other \<> :quoted "" :next "1"})`)
    const [node] = nodesOf(tree)
    expect(node!.fields.get("name")).toBe("a (b) :c")
    expect(node!.fields.get("other")).toBe("<>")
    expect(node!.fields.get("quoted")).toBe("")
    expect(node!.fields.get("next")).toBe("1")
  })

  it("reads past the bytes of a constant", () => {
    const [node] = nodesOf(parseNodeTree("({CONST :constvalue 4 [ 1 0 -1 0 ] :constisnull false})"))
    expect(node!.fields.get("constisnull")).toBe("false")
  })

  it("has no query where there is none", () => {
    expect(queryOf(parseNodeTree("<>"))).toBeUndefined()
    expect(queryOf(parseNodeTree("({VAR :a 1})"))).toBeUndefined()
  })
})

describe("the messages of the mapper", () => {
  const bytes = new TextEncoder().encode(frame({ text: "ığ😀" }) + frame({ id: 2 }))

  it("come out whole however the stream is cut", () => {
    for (const size of [1, 7, bytes.length]) {
      const reader = new MessageReader()
      const messages: unknown[] = []
      for (let at = 0; at < bytes.length; at += size) {
        messages.push(...reader.push(bytes.subarray(at, at + size)))
      }
      expect(messages).toEqual([{ text: "ığ😀" }, { id: 2 }])
    }
  })
})
