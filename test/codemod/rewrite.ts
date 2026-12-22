import { expect } from "vitest"

import { codemod } from "../../packages/codemod/src/codemod.ts"
import { anchorOf } from "../../packages/codemod/src/headings.ts"

export interface Rewritten {
  /** The text of every file after the run. */
  readonly files: Readonly<Record<string, string>>
  /** `path:line #anchor` of every note, in order. */
  readonly places: readonly string[]
  readonly messages: readonly string[]
}

/** Runs the codemod, and runs it again to see that the second run changes nothing. */
export function rewrite(sources: Readonly<Record<string, string>>): Rewritten {
  const { changed, notes, failures } = codemod(Object.entries(sources))
  expect(failures).toEqual([])
  const files = { ...sources, ...Object.fromEntries(changed) }
  const again = codemod(Object.entries(files))
  expect(again.failures).toEqual([])
  expect(Object.fromEntries(again.changed)).toEqual({})
  return {
    files,
    places: notes.map((note) => `${note.path}:${note.line} #${anchorOf(note.heading)}`),
    messages: notes.map((note) => note.message),
  }
}

/** One file, `a.ts`, and its text after the run. */
export function rewriteFile(text: string): string {
  return rewrite({ "a.ts": text }).files["a.ts"]!
}

/** The notes of one file, as `line #anchor`. */
export function notesOf(text: string): string[] {
  return rewrite({ "a.ts": text }).places.map((place) => place.replace("a.ts:", ""))
}
