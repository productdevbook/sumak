import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, isAbsolute, resolve } from "node:path"

import { InvalidConfigError } from "../errors.ts"

/** What sumak reads of a tsconfig.json, with everything it extends. */
export interface SqlTsconfig {
  readonly file: string
  /** The options of the `contentMappers` entry for sumak. */
  readonly options: Readonly<Record<string, unknown>>
  /** `undefined` when the config names none. */
  readonly outDir: string | undefined
  readonly rootDir: string
  /** The SQL files of the program, by the rules of `files`, `include` and `exclude`. */
  sqlFiles(): string[]
  /** Every other file in the same directories that `matches` takes. */
  find(matches: (name: string) => boolean): string[]
  /** Whether a file would be one of them if it were there. */
  includes(file: string): boolean
}

interface RawConfig {
  readonly extends?: string | readonly string[]
  readonly files?: readonly string[]
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly contentMappers?: readonly {
    readonly package?: string
    readonly options?: Readonly<Record<string, unknown>>
  }[]
  readonly compilerOptions?: { readonly outDir?: string; readonly rootDir?: string }
}

const posix = (path: string): string => path.replaceAll("\\", "/")

/** JSON with comments and trailing commas, as TypeScript reads its configs. */
export function parseJsonc(text: string): unknown {
  const token = /"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[^]*?\*\//g
  const plain = text
    .replace(/^\uFEFF/, "")
    .replaceAll(token, (found) => (found.startsWith('"') ? found : " "))
  const comma = /"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g
  return JSON.parse(plain.replaceAll(comma, (found) => (found === "," ? "" : found)))
}

function readRaw(file: string): RawConfig {
  try {
    return (parseJsonc(readFileSync(file, "utf8")) ?? {}) as RawConfig
  } catch (error) {
    throw new InvalidConfigError(`${file}: ${(error as Error).message}`, "tsconfig")
  }
}

function extended(file: string, name: string): string {
  if (isAbsolute(name) || /^\.\.?(?:\/|$)/.test(name)) {
    const path = resolve(dirname(file), name)
    return existsSync(path) && !statSync(path).isDirectory() ? path : `${path}.json`
  }
  const from = createRequire(file)
  for (const candidate of [name, `${name}.json`, `${name}/tsconfig.json`]) {
    try {
      const path = from.resolve(candidate)
      if (path.endsWith(".json")) return path
    } catch {
      // The next way to write it may be the one that resolves.
    }
  }
  throw new InvalidConfigError(`${file} extends ${name}, which is not there`, "tsconfig")
}

/** The paths of a config are from its own directory, also where another config inherits them. */
interface Merged {
  readonly files?: readonly string[]
  readonly include?: readonly string[]
  readonly exclude?: readonly string[]
  readonly contentMappers?: RawConfig["contentMappers"]
  readonly outDir?: string
  readonly rootDir?: string
}

function merge(file: string, main: string, seen: readonly string[]): Merged {
  if (seen.includes(file)) {
    throw new InvalidConfigError(`${file} extends itself`, "tsconfig")
  }
  const raw = readRaw(file)
  const at = (path: string): string =>
    posix(
      resolve(
        dirname(file),
        path.replace(/^\$\{configDir\}/, () => dirname(main)),
      ),
    )
  const parents = raw.extends === undefined ? [] : [raw.extends].flat()
  const base = parents.reduce<Merged>(
    (merged, name) => ({ ...merged, ...merge(extended(file, name), main, [...seen, file]) }),
    {},
  )
  const { outDir, rootDir } = raw.compilerOptions ?? {}
  return {
    ...base,
    ...(raw.files === undefined ? {} : { files: raw.files.map(at) }),
    ...(raw.include === undefined ? {} : { include: raw.include.map(at) }),
    ...(raw.exclude === undefined ? {} : { exclude: raw.exclude.map(at) }),
    ...(raw.contentMappers === undefined ? {} : { contentMappers: raw.contentMappers }),
    ...(outDir === undefined ? {} : { outDir: at(outDir) }),
    ...(rootDir === undefined ? {} : { rootDir: at(rootDir) }),
  }
}

const WILD = /[*?]/

const escaped = (text: string): string => text.replaceAll(/[.+^${}()|[\]\\]/g, "\\$&")

const segment = (text: string): string =>
  escaped(text).replaceAll("*", "[^/]*").replaceAll("?", "[^/]")

/** What `**` never goes into by itself. */
const SKIPPED = "(?!(?:node_modules|bower_components|jspm_packages)/)[^/.][^/]*/"

interface Pattern {
  /** The directory in front of the first wildcard. */
  readonly base: string
  readonly matches: RegExp
}

function includePattern(path: string): Pattern {
  // A pattern for the TypeScript of a directory takes the SQL files beside it too.
  const parts = path.replace(/\.[cm]?tsx?$/, ".sql").split("/")
  const last = parts.at(-1)!
  if (!WILD.test(last) && !last.endsWith(".sql")) parts.push("**", "*")
  else if (last === "**") parts.push("*")
  const wild = parts.findIndex((part) => WILD.test(part))
  const fixed = wild === -1 ? parts.length - 1 : wild
  const body = parts.map((part, i) => {
    if (part === "**") return `(?:${SKIPPED})*`
    const hidden = /^[*?]/.test(part) ? "(?!\\.)" : ""
    return hidden + segment(part) + (i === parts.length - 1 ? "" : "/")
  })
  return { base: parts.slice(0, fixed).join("/"), matches: new RegExp(`^${body.join("")}$`) }
}

function excludePattern(path: string): RegExp {
  const parts = path.split("/")
  const body = parts.map((part, i) => {
    if (part === "**") return i === parts.length - 1 ? ".*" : "(?:[^/]+/)*"
    return segment(part) + (i === parts.length - 1 ? "" : "/")
  })
  return new RegExp(`^${body.join("")}(?:/|$)`)
}

function* walk(dir: string, skip: (path: string) => boolean): Generator<string> {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    const path = `${dir}/${name}`
    if (name === "node_modules" || name === ".git" || skip(path)) continue
    let directory: boolean
    try {
      directory = statSync(path).isDirectory()
    } catch {
      continue
    }
    if (directory) yield* walk(path, skip)
    else yield path
  }
}

/** The schema of a config when it is a SQL file. */
export function sqlSchemaOf(tsconfig: string): string | undefined {
  const { file, options } = readSqlTsconfig(tsconfig)
  const { schema } = options
  return typeof schema === "string" && schema.endsWith(".sql")
    ? resolve(dirname(file), schema)
    : undefined
}

/** Reads the config sumak's commands, preload and plugins share with TypeScript. */
export function readSqlTsconfig(path: string): SqlTsconfig {
  const file = resolve(path)
  if (!existsSync(file)) throw new InvalidConfigError(`there is no ${file}`, "tsconfig")
  const merged = merge(file, file, [])
  const options = merged.contentMappers?.find((mapper) => mapper.package === "sumak")?.options
  if (options === undefined) {
    throw new InvalidConfigError(
      `${file} has no entry for sumak in contentMappers; add { "package": "sumak", "extensions": [".sql"], "options": { "schema": "./src/schema.ts" } }`,
      "tsconfig",
    )
  }
  const root = posix(dirname(file))
  const { outDir, rootDir = root } = merged
  const files = (merged.files ?? []).filter((name) => name.endsWith(".sql"))
  const include = (merged.include ?? (merged.files === undefined ? [`${root}/**/*`] : [])).map(
    includePattern,
  )
  const excluded = (
    merged.exclude ?? [`${root}/node_modules`, ...(outDir === undefined ? [] : [outDir])]
  ).map(excludePattern)
  const isExcluded = (name: string): boolean => excluded.some((pattern) => pattern.test(name))
  const includes = (name: string): boolean => {
    const wanted = posix(name)
    if (files.includes(wanted)) return true
    return !isExcluded(wanted) && include.some(({ matches }) => matches.test(wanted))
  }
  const find = (matches: (name: string) => boolean): string[] => {
    const found = include.flatMap(({ base }) => [...walk(base, isExcluded)]).filter(matches)
    return [...new Set(found)].sort()
  }
  return {
    file,
    options,
    outDir,
    rootDir,
    includes,
    find,
    sqlFiles: () =>
      [...new Set([...files, ...find((name) => name.endsWith(".sql") && includes(name))])].sort(),
  }
}
