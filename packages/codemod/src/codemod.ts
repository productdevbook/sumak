import { findingsIn } from "./findings.ts"
import type { Heading } from "./headings.ts"
import { Project } from "./project.ts"
import type { Finding } from "./project.ts"
import { rewriteCamelCase } from "./transforms/camel-case.ts"
import { rewriteDefineConfig } from "./transforms/define-config.ts"
import { rewriteImports } from "./transforms/imports.ts"
import { rewriteManifest } from "./transforms/manifest.ts"
import { rewriteOptions } from "./transforms/options.ts"

/** A change you have to make yourself. */
export interface Note {
  readonly path: string
  readonly line: number
  readonly message: string
  readonly heading: Heading
}

export interface CodemodResult {
  /** The new text of each file that changed. */
  readonly changed: ReadonlyMap<string, string>
  readonly notes: readonly Note[]
  /** The files that are not valid code. */
  readonly failures: readonly { readonly path: string; readonly message: string }[]
}

/**
 * Rewrites a project from sumak 0.3 to 1.0. `sources` holds the text of each file by its path,
 * with `/` between directories; nothing is read or written. `lines` says which text the line
 * numbers of the notes count in: the new one, or the original for a dry run.
 */
export function codemod(
  sources: Iterable<readonly [path: string, text: string]>,
  { lines = "current" }: { readonly lines?: "current" | "original" } = {},
): CodemodResult {
  const project = new Project(sources)
  const files = [...project.files.values()]
  for (const file of files) {
    rewriteImports(file)
    rewriteOptions(file)
  }
  for (const file of files) rewriteDefineConfig(project, file)
  const findings = [
    ...rewriteCamelCase(project),
    ...findingsIn(project),
    ...project.manifests.flatMap(rewriteManifest),
  ]
  return {
    changed: new Map(
      [...files, ...project.manifests]
        .filter((file) => file.text !== file.original)
        .map((file) => [file.path, file.text]),
    ),
    notes: notesOf(findings, lines),
    failures: project.failures,
  }
}

function notesOf(findings: readonly Finding[], lines: "current" | "original"): Note[] {
  const notes = new Map<string, Note>()
  for (const { file, offset, message, heading } of findings) {
    const line = file.line(offset, lines)
    notes.set(`${file.path}:${line} ${message}`, { path: file.path, line, message, heading })
  }
  return [...notes.values()].sort(
    (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line,
  )
}
