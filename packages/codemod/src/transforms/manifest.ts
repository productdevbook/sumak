import { keyOf, propertyOf } from "../ast.ts"
import type { Node } from "../ast.ts"
import type { Heading } from "../headings.ts"
import type { Finding } from "../project.ts"
import type { Edit, SourceFile } from "../source-file.ts"

const SUBCOMMANDS = new Set([
  "baseline",
  "check",
  "generate",
  "hash",
  "plan",
  "push",
  "squash",
  "status",
  "verify",
])

/**
 * `sumak migrate up` in the scripts of a package.json becomes `sumak migrate push`. The words
 * mean something else since 0.8, so only a package that still asks for an older sumak is read.
 */
export function rewriteManifest(file: SourceFile): Finding[] {
  const root = file.program
  if (root.type !== "ObjectExpression" || !asksForOldSumak(root)) return []
  const scripts = propertyOf(root, "scripts")?.value as Node | undefined
  if (scripts?.type !== "ObjectExpression") return []

  const edits: Edit[] = []
  const pending: { property: Node; message: string; heading: Heading }[] = []
  for (const property of scripts.properties as Node[]) {
    const value = property.value as Node
    if (value.type !== "StringLiteral") continue
    const start = value.start + 1
    const text = file.text.slice(start, value.end - 1)
    const report = (message: string, heading: Heading) =>
      pending.push({ property, message: `script "${keyOf(property)}": ${message}`, heading })

    for (const match of text.matchAll(/\bsumak\s+(migrate|generate|introspect)\b([^&|;]*)/g)) {
      const [command, name, rest] = match as unknown as [string, string, string]
      const words = rest.trim().split(/\s+/).filter(Boolean)
      if (name === "generate") {
        report(
          "`sumak generate` is gone: `sumak migrate generate --name <name>` writes a migration file, `sumak migrate plan` prints the SQL",
          "The migrate commands",
        )
      } else if (name === "introspect") {
        if (!words.some((word) => /^--(?:force|print|check)$/.test(word)))
          report(
            "`sumak introspect` needs --force to overwrite a file",
            "Introspection and the CLI",
          )
      } else {
        const push = pushed(command, words)
        if (push === undefined) {
          if (!SUBCOMMANDS.has(words[0] ?? ""))
            report(
              "`sumak migrate` ran what is `sumak migrate push` now; a flag in front of the subcommand hid it",
              "The migrate commands",
            )
        } else {
          edits.push({
            start: start + match.index,
            end: start + match.index + command.length,
            text: push,
          })
        }
        const pushes = push !== undefined || words[0] === "push"
        if (pushes && words.includes("--allow-destructive") && !words.includes("--yes"))
          report(
            "`sumak migrate push --allow-destructive` asks before it loses data, and refuses without a terminal unless --yes is given",
            "Statements that lose data need --yes",
          )
      }
    }
  }
  file.edit(edits)
  const after = propertyOf(file.program, "scripts")!.value.properties as Node[]
  const before = scripts.properties as Node[]
  return pending.map(({ property, message, heading }) => ({
    file,
    offset: after[before.indexOf(property)]!.start,
    message,
    heading,
  }))
}

/** The command with `push`; undefined when it is another one, or not certain. */
function pushed(command: string, words: readonly string[]): string | undefined {
  if (words[0] === "up") return command.replace(/^(sumak\s+migrate\s+)up\b/, "$1push")
  const hidden = words.some((word) => word === "up" || word === "plan")
  if (hidden || (words[0] !== undefined && !words[0].startsWith("-"))) return undefined
  return command.replace(/^sumak\s+migrate/, "$& push")
}

function asksForOldSumak(root: Node): boolean {
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    const packages = propertyOf(root, field)?.value as Node | undefined
    if (packages?.type !== "ObjectExpression") continue
    const range = propertyOf(packages, "sumak")?.value as Node | undefined
    const minor = /^[~^>=v\s]*0\.(\d+)/.exec((range?.value as string | undefined) ?? "")?.[1]
    if (minor !== undefined && Number(minor) < 8) return true
  }
  return false
}
