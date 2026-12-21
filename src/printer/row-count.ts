import type { ExpressionNode, ParamNode } from "../ast/nodes.ts"
import { RowCountCodec } from "../schema/codec.ts"

const LIMIT = new RowCountCodec(".limit()")
const FETCH = new RowCountCodec(".limit()", true)
const OFFSET = new RowCountCodec(".offset()")

export type RowCountKind = "limit" | "fetch" | "offset"

const CODECS: Record<RowCountKind, RowCountCodec> = { limit: LIMIT, fetch: FETCH, offset: OFFSET }

let asText = false

/** Runs `print` with LIMIT and OFFSET numbers in the text: the body of a view or a function takes no parameters. */
export function withTextCounts<T>(print: () => T): T {
  const outer = asText
  asText = true
  try {
    return print()
  } finally {
    asText = outer
  }
}

/** The parameter a LIMIT or OFFSET number is bound as; `undefined` when the node prints as it is. */
export function rowCountParam(node: ExpressionNode, kind: RowCountKind): ParamNode | undefined {
  if (node.type === "param") return { ...node, codec: CODECS[kind], visible: true }
  if (asText || node.type !== "literal" || typeof node.value !== "number") return undefined
  return { type: "param", index: 0, value: node.value, codec: CODECS[kind], visible: true }
}
