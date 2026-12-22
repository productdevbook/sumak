import { readFile } from "node:fs/promises"

interface PackageJson {
  readonly version: string
  readonly exports: Readonly<Record<string, unknown>>
  readonly peerDependencies: Readonly<Record<string, string>>
}

/** The package.json of sumak: src/cli and dist/cli are at the same depth of the package. */
export async function packageJson(): Promise<PackageJson> {
  const text = await readFile(new URL("../../package.json", import.meta.url), "utf8")
  return JSON.parse(text) as PackageJson
}
