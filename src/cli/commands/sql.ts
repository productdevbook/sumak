import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"

import type { DescribedFile } from "../../sql/describe.ts"
import { sourceOf } from "../../sql/describe.ts"
import { emitDeclarations } from "../../sql/emit-types.ts"
import { queryModule } from "../../sql/js-module.ts"
import { located } from "../../sql/locate.ts"
import { openConfig } from "../../sql/open-project.ts"
import type { OpenConfig } from "../../sql/open-project.ts"
import { SqlFileProblem } from "../../sql/problem.ts"
import type { SqlProject } from "../../sql/project.ts"
import type { Flags } from "../args.ts"
import { valueOf } from "../args.ts"
import { CliError } from "../errors.ts"
import type { CliIo } from "../io.ts"
import type { Output } from "../output.ts"

interface Checked {
  readonly described: ReadonlyMap<string, DescribedFile>
  /** The files with an error, and the error as `file:line:column: message`. */
  readonly problems: ReadonlyMap<string, string>
}

const DECLARATION = ".d.sql.ts"
const HEADER = "// Written by `sumak sql types`. Do not edit.\n"

const posix = (path: string): string => path.replaceAll("\\", "/")
/** Git may check a file out with the line ends of Windows. */
const readLf = (file: string): string => readFileSync(file, "utf8").replaceAll("\r\n", "\n")
const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`

/**
 * `sumak sql <check|types|build>`: SQL files without TypeScript's content mapper. It reads the
 * tsconfig the mapper reads, and no config of sumak.
 */
export async function sqlCommand(
  io: CliIo,
  out: Output,
  sub: string,
  flags: Flags,
): Promise<number> {
  const tsconfig = resolve(io.cwd, valueOf(flags, "tsconfig") ?? "tsconfig.json")
  const opened = await openConfig(tsconfig, io.env)
  try {
    if (sub === "types") return await writeTypes(opened, io, out, flags.check === true)
    if (sub === "build") return await build(opened, io, out)
    const { described, problems } = await describeAll(opened, io)
    report(problems, out)
    if (problems.size > 0) return 1
    out.note(`checked ${count(described.size, "SQL file")}`)
    return 0
  } finally {
    await opened.project.close()
  }
}

async function describeAll({ config, project }: OpenConfig, io: CliIo): Promise<Checked> {
  const described = new Map<string, DescribedFile>()
  const problems = new Map<string, string>()
  for (const file of config.sqlFiles()) {
    if (project.schemaCode(file) !== undefined) continue
    const text = readFileSync(file, "utf8")
    try {
      described.set(file, await project.describe(text))
    } catch (error) {
      if (!(error instanceof SqlFileProblem)) throw error
      problems.set(file, located(error, posix(relative(io.cwd, file)), text))
    }
  }
  return { described, problems }
}

function report(problems: Checked["problems"], out: Output): void {
  for (const problem of problems.values()) out.note(problem)
  if (problems.size > 0) out.error(`${count(problems.size, "SQL file")} with an error`)
}

const declarationOf = (file: string): string => file.replace(/\.sql$/, DECLARATION)
const sqlOf = (declaration: string): string => `${declaration.slice(0, -DECLARATION.length)}.sql`

async function writeTypes(
  opened: OpenConfig,
  io: CliIo,
  out: Output,
  onlyCheck: boolean,
): Promise<number> {
  const { config, project } = opened
  if (project.sqlSchemaFile !== undefined) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      "a schema written in SQL needs TypeScript 7.1; write a schema module with sumak introspect and name it in the option schema",
    )
  }
  const { described, problems } = await describeAll(opened, io)
  const wrong: string[] = []
  const show = (file: string): string => posix(relative(io.cwd, file))
  for (const [file, one] of described) {
    const target = declarationOf(file)
    const text = HEADER + emitDeclarations(one, project.schemaImport(file))
    const old = existsSync(target) ? readLf(target) : undefined
    if (old === text) continue
    if (onlyCheck) wrong.push(`${show(target)}: ${old === undefined ? "missing" : "stale"}`)
    else writeFileSync(target, text)
  }
  for (const file of config.find((name) => name.endsWith(DECLARATION))) {
    // One without the header is somebody's own declaration of a SQL file.
    if (existsSync(sqlOf(file)) || !config.includes(sqlOf(file))) continue
    if (!readLf(file).startsWith(HEADER)) continue
    if (onlyCheck) wrong.push(`${show(file)}: left over, there is no ${show(sqlOf(file))}`)
    else rmSync(file)
  }
  report(problems, out)
  for (const line of wrong) out.note(line)
  if (wrong.length > 0) out.note("run `sumak sql types` and commit what it writes")
  if (problems.size > 0) return 1
  if (wrong.length > 0) return 2
  out.note(`${onlyCheck ? "checked" : "wrote"} the types of ${count(described.size, "SQL file")}`)
  return 0
}

/** Writes the module of each SQL file where `tsc` puts the output of a file beside it. */
async function build(opened: OpenConfig, io: CliIo, out: Output): Promise<number> {
  const { config, project } = opened
  const { outDir, rootDir } = config
  if (outDir === undefined) {
    throw new CliError(
      "SUMAK_CLI_USAGE",
      `${config.file} has no outDir: sumak sql build writes beside the output of tsc`,
    )
  }
  const { described, problems } = await describeAll(opened, io)
  report(problems, out)
  if (problems.size > 0) return 1
  const modules = [...described].map(
    ([file, one]) => [file, queryModule(sourceOf(one, project.pathOf(file)))] as const,
  )
  const schema = await schemaModuleOf(project)
  for (const [file, code] of [...modules, ...schema]) {
    const inside = posix(relative(rootDir, file))
    if (inside.startsWith("../")) {
      throw new CliError("SUMAK_CLI_USAGE", `${file} is outside rootDir ${rootDir}`)
    }
    const target = resolve(outDir, `${inside}.js`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, code)
  }
  out.note(`wrote ${count(modules.length + schema.length, "module")} to ${outDir}`)
  return 0
}

async function schemaModuleOf(project: SqlProject): Promise<(readonly [string, string])[]> {
  const file = project.sqlSchemaFile
  return file === undefined ? [] : [[file, await project.javaScript(file, "")]]
}
