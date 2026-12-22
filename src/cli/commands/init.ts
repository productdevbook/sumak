import { lstat, mkdir, writeFile } from "node:fs/promises"
import { resolve } from "node:path"

import type { SQLDialect } from "../../types.ts"
import { quote } from "../../utils/quote.ts"
import type { Flags } from "../args.ts"
import { valueOf } from "../args.ts"
import { withoutTransactions, withRange } from "../clients.ts"
import { CliError } from "../errors.ts"
import { INIT_DRIVERS, initFiles, installCommands } from "../init-files.ts"
import type { CliIo } from "../io.ts"
import { CONFIG_NAMES } from "../load-config.ts"
import type { Output } from "../output.ts"
import { packageJson } from "../package-json.ts"

const DIALECTS = ["pg", "mysql", "sqlite", "mssql"] as const satisfies readonly SQLDialect[]

/**
 * `sumak init`: write `sumak.config.ts` and `src/schema.ts` into the working directory. It loads
 * no config and installs nothing; the commands for that go to stderr.
 */
export async function initCommand(io: CliIo, out: Output, flags: Flags): Promise<number> {
  const dialect = await answer(io, flags, "dialect", DIALECTS)
  const { exports, peerDependencies } = await packageJson()
  const drivers = Object.entries(INIT_DRIVERS[dialect])
    .filter(([, { adapter }]) => Object.hasOwn(exports, `./drivers/${adapter}`))
    .map(([name]) => name)
  const driver = await answer(io, flags, "driver", drivers, ` for ${dialect}`)

  const files = Object.entries(initFiles(dialect, driver))
  const there: string[] = []
  for (const [name] of files) {
    if (await exists(resolve(io.cwd, name))) there.push(name)
  }
  if (there.length > 0 && flags.force !== true) {
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `${there.join(" and ")} ${there.length === 1 ? "exists" : "exist"}; nothing was written. Pass --force to overwrite`,
    )
  }
  for (const name of CONFIG_NAMES) {
    if (files.some(([own]) => own === name) || !(await exists(resolve(io.cwd, name)))) continue
    throw new CliError(
      "SUMAK_CLI_REFUSED",
      `${name} exists, and the CLI takes one config; nothing was written`,
    )
  }
  await mkdir(resolve(io.cwd, "src"), { recursive: true })
  for (const [name, text] of files) {
    const flag = flags.force === true ? "w" : "wx"
    await writeFile(resolve(io.cwd, name), text, { encoding: "utf8", flag })
    out.note(`wrote ${name}`)
  }
  const named = (name: string): string => withRange(name, peerDependencies)
  for (const command of installCommands(dialect, driver, named)) out.note(command)
  const { factory, note } = INIT_DRIVERS[dialect][driver]!
  if (note !== undefined) out.note(note)
  if (factory === "d1Driver" || factory === "neonHttpDriver") out.note(withoutTransactions(factory))
  return 0
}

/** The value of a flag, or what a terminal answers in its place. */
async function answer<T extends string>(
  io: CliIo,
  flags: Flags,
  name: "dialect" | "driver",
  allowed: readonly T[],
  where = "",
): Promise<T> {
  const list = allowed.join(", ")
  const given =
    valueOf(flags, name) ??
    (io.isTTY ? (await io.prompt(`${name}${where} (${list}): `)).trim() : undefined)
  if (given === undefined) {
    throw new CliError("SUMAK_CLI_USAGE", `init needs --${name}${where}, one of ${list}`)
  }
  const found = allowed.find((name) => name === given)
  if (found !== undefined) return found
  throw new CliError("SUMAK_CLI_USAGE", `--${name}${where} is one of ${list}, not ${quote(given)}`)
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  )
