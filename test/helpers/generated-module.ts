import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const SRC = resolve(import.meta.dirname, "../../src")
const ENTRY: Record<string, string> = { sumak: "index.ts" }

/** Writes generated schema source to a file and imports it, with the package entries read from `src`. */
export async function loadGenerated(code: string): Promise<Record<string, any>> {
  const dir = await mkdtemp(join(tmpdir(), "sumak-generated-"))
  const path = join(dir, "schema.ts")
  const source = code.replace(
    /from "(sumak(?:\/([a-z0-9-]+))?)"/g,
    (_, entry: string, sub: string | undefined) =>
      `from ${JSON.stringify(join(SRC, ENTRY[entry] ?? `${sub}.ts`))}`,
  )
  try {
    await writeFile(path, source)
    return await import(/* @vite-ignore */ path)
  } finally {
    await rm(dir, { recursive: true })
  }
}
