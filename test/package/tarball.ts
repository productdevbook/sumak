import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"

export interface Manifest {
  readonly version: string
  readonly bin: Record<string, string>
  readonly engines: Record<string, string>
  readonly exports: Record<string, { types: string; default: string }>
}

export interface Unpacked {
  readonly dir: string
  readonly files: ReadonlySet<string>
  readonly manifest: Manifest
  read(path: string): string
  remove(): void
}

/** The tarball SUMAK_TARBALL names, or one packed here from the built `dist`. */
export function unpackTarball(): Unpacked {
  const work = mkdtempSync(join(tmpdir(), "sumak-package-"))
  let tarball = (process as unknown as { env: Record<string, string | undefined> }).env
    .SUMAK_TARBALL
  if (tarball === undefined) {
    if (!existsSync(join("dist", "index.mjs"))) {
      execFileSync(join("node_modules", ".bin", "tsdown"), [])
    }
    execFileSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", work])
    tarball = join(
      work,
      readdirSync(work).find((name) => name.endsWith(".tgz"))!,
    )
  }
  execFileSync("tar", ["-xzf", resolve(tarball), "-C", work])
  const dir = join(work, "package")
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
  const read = (path: string) => readFileSync(join(dir, path), "utf8")
  return {
    dir,
    files: new Set(files),
    manifest: JSON.parse(read("package.json")) as Manifest,
    read,
    remove: () => rmSync(work, { recursive: true, force: true }),
  }
}

const IMPORT =
  /(?:^|[\n;])\s*(?:import|export)\s(?:(?:(?!\$\{)[^"';])*?\sfrom\s+)?["']([^"'\n]+)["']|\bimport\(\s*["']([^"'\n]+)["']\s*\)/g

export function importSpecifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
  return [...code.matchAll(IMPORT)].map((match) => (match[1] ?? match[2])!)
}
