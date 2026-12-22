import { readFileSync, readdirSync } from "node:fs"

import { describe, expect, it } from "vitest"

/** The files whose messages are built apart from the `Problem` that carries them. */
const APART = ["query/with-relations.ts"]
/** What fills a message with something other than a name of the user. */
const NOT_A_NAME = ["What", "D", "Owners"]
/** Types of the public API a message may start with. */
const TYPES = ["InferRow"]

interface Message {
  readonly file: string
  readonly text: string
}

/** The string or template literal at `start`, without its quotes. */
function literalAt(source: string, start: number): string {
  const quote = source[start]!
  let depth = 0
  for (let i = start + 1; i < source.length; i++) {
    if (quote === "`" && source.startsWith("${", i)) depth++
    else if (depth > 0 && source[i] === "}") depth--
    else if (depth === 0 && source[i] === quote) return source.slice(start + 1, i)
  }
  throw new Error("a literal without an end")
}

function messages(): Message[] {
  const found: Message[] = []
  for (const name of readdirSync("src", { recursive: true, encoding: "utf8" })) {
    const file = name.replaceAll("\\", "/")
    if (!file.endsWith(".ts") || file === "problem.ts") continue
    const source = readFileSync(`src/${file}`, "utf8")
    for (const match of source.matchAll(/\bProblem<\s*(?=["`])/g)) {
      found.push({ file, text: literalAt(source, match.index + match[0].length) })
    }
    if (!APART.includes(file)) continue
    for (const match of source.matchAll(/^\s*[?:]\s*(?=`)/gm)) {
      found.push({ file, text: literalAt(source, match.index + match[0].length) })
    }
  }
  return found
}

/** The message with every `${...}` written as `<name>`, the name of what fills it. */
function shown(text: string): string {
  let out = ""
  for (let i = 0; i < text.length; i++) {
    if (!text.startsWith("${", i)) {
      out += text[i]
      continue
    }
    const end = text.indexOf("}", i)
    out += `<${/[A-Za-z]+/.exec(text.slice(i + 2, end))![0]}>`
    i = end
  }
  return out
}

/** The rules a message breaks. */
function broken(text: string): string[] {
  const message = shown(text)
  const unquoted = message.replaceAll(/"[^"]*"/g, '""')
  const names = [...unquoted.matchAll(/<([A-Za-z]+)>/g)].map((m) => m[1]!)
  const start = /^(?:[a-z][A-Za-z]*(?:\(\))?|[A-Z]{2,}|"|<What>)/.test(message)
  const rules: Record<string, boolean> = {
    "is one line": !message.includes("\n"),
    "is under 120 characters": message.length < 120,
    "has no full stop at the end": !message.endsWith("."),
    "starts with the thing at fault": start || TYPES.some((type) => message.startsWith(type)),
    "has a name of the user in double quotes": names.every((name) => NOT_A_NAME.includes(name)),
    "has one colon at most": unquoted.split(":").length <= 2,
    "is one sentence": !/[^.]\. [A-Z]/.test(unquoted),
    "holds no type": !/\bnever\b|\bunknown\b(?! column)|[{;]\s*[a-z]+:/.test(unquoted),
  }
  return Object.keys(rules).filter((rule) => !rules[rule])
}

describe("the messages of the type errors", () => {
  const all = messages()

  it("are found, those of a relation included", () => {
    const texts = all.map((m) => shown(m.text))
    expect(texts).toContain("<What> is not available on <D>")
    expect(texts).toContain('"<TableAlias>" is already in this query: pass an alias')
    expect(texts).toContain('"<N>" is not a relation of "<T>"')
    expect(texts.length).toBeGreaterThan(15)
  })

  it.each(all.map((m) => [shown(m.text), m] as const))("%s", (_shown, { text }) => {
    expect(broken(text)).toEqual([])
  })

  it.each([
    ["Already in this query", "starts with the thing at fault"],
    ["select() needs a column.", "has no full stop at the end"],
    ["${K} is not a column", "has a name of the user in double quotes"],
    ["select() failed: it needs a column: pass one", "has one colon at most"],
    ["select() got never", "holds no type"],
    ["select() needs a column\nor two", "is one line"],
    [`select() ${"x".repeat(120)}`, "is under 120 characters"],
  ])("the rules refuse %j", (text, rule) => {
    expect(broken(text)).toContain(rule)
  })
})
