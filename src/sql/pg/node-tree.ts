/**
 * A value of PostgreSQL's node text (`pg_node_tree`): a node, a list, or a word as text. `<>` is
 * `null`, `(b 3)` and `(i 1 2)` are lists that start with their letter.
 */
export type TreeValue = TreeNode | string | null | readonly TreeValue[]

export interface TreeNode {
  readonly node: string
  readonly fields: ReadonlyMap<string, TreeValue>
}

interface Word {
  readonly text: string
  /** The first character was escaped, so it is a letter of the value and not syntax. */
  readonly escaped: boolean
}

const BRACKETS = "(){}"

class Reader {
  readonly #text: string
  #at = 0

  constructor(text: string) {
    this.#text = text
  }

  next(): Word | undefined {
    const text = this.#text
    while (/\s/.test(text[this.#at] ?? "")) this.#at++
    const first = text[this.#at]
    if (first === undefined) return undefined
    if (BRACKETS.includes(first)) {
      this.#at++
      return { text: first, escaped: false }
    }
    let word = ""
    for (;;) {
      const char = text[this.#at]
      if (char === undefined || /\s/.test(char) || BRACKETS.includes(char)) break
      if (char === "\\") word += text[++this.#at] ?? ""
      else word += char
      this.#at++
    }
    return { text: word, escaped: first === "\\" }
  }

  peek(): Word | undefined {
    const at = this.#at
    const word = this.next()
    this.#at = at
    return word
  }

  value(): TreeValue {
    const word = this.next()
    if (word === undefined || word.escaped) return word?.text ?? null
    const { text } = word
    if (text === "(") return this.#list()
    if (text === "{") return this.#node()
    if (text === "<>") return null
    return text.length > 1 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text
  }

  #list(): TreeValue[] {
    const values: TreeValue[] = []
    while (this.peek() !== undefined && !this.#ends(")")) values.push(this.value())
    this.next()
    return values
  }

  #ends(bracket: string): boolean {
    const word = this.peek()
    return word === undefined || (word.text === bracket && !word.escaped)
  }

  #node(): TreeNode {
    const node = this.next()?.text ?? ""
    const fields = new Map<string, TreeValue>()
    while (!this.#ends("}")) {
      const field = this.next()!.text
      const values = [this.value()]
      // A constant's bytes are several words: `:constvalue 4 [ 1 0 0 0 ]`.
      while (!this.#ends("}") && !this.peek()!.text.startsWith(":")) values.push(this.value())
      fields.set(field.slice(1), values.length === 1 ? values[0]! : values)
    }
    this.next()
    return { node, fields }
  }
}

export function parseNodeTree(text: string): TreeValue {
  return new Reader(text).value()
}

export function isNode(value: TreeValue | undefined): value is TreeNode {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function listOf(value: TreeValue | undefined): readonly TreeValue[] {
  return Array.isArray(value) ? value : []
}

/** The nodes directly in a list. */
export function nodesOf(value: TreeValue | undefined): readonly TreeNode[] {
  return listOf(value).filter(isNode)
}

/** The first statement in the text of a function body or of a view's rule. */
export function queryOf(value: TreeValue): TreeNode | undefined {
  if (isNode(value)) return value.node === "QUERY" ? value : undefined
  for (const item of listOf(value)) {
    const found = queryOf(item)
    if (found !== undefined) return found
  }
  return undefined
}
