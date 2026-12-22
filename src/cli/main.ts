import { parseArgs, valueOf } from "./args.ts"
import { doctor } from "./commands/doctor.ts"
import { initCommand } from "./commands/init.ts"
import { introspectCommand } from "./commands/introspect.ts"
import { migrateCommand } from "./commands/migrate.ts"
import { sqlCommand } from "./commands/sql.ts"
import { openContext } from "./context.ts"
import type { Context } from "./context.ts"
import { failureText } from "./errors.ts"
import { HELP } from "./help.ts"
import { processIo } from "./io.ts"
import type { CliIo } from "./io.ts"
import { loadConfig } from "./load-config.ts"
import { createOutput } from "./output.ts"
import type { Output } from "./output.ts"
import { packageJson } from "./package-json.ts"

/**
 * Run the `sumak` command line in this process and resolve to its exit code: 0 done, 1 an error,
 * 2 a check that found a difference. `argv` begins after the program's name. The driver of the
 * config's instance is closed when the command ends.
 *
 * ```ts
 * import { runCli } from "sumak/cli"
 *
 * process.exitCode = await runCli(["migrate", "up", "--env", "staging"])
 * ```
 */
export async function runCli(argv: readonly string[], io: CliIo = processIo()): Promise<number> {
  const out = createOutput(io)
  let ctx: Context | undefined
  try {
    const { command, positional, flags } = parseArgs(argv)
    if (flags.help === true || command === "help") {
      out.data(HELP)
      return 0
    }
    if (flags.version === true) {
      out.data(`${(await packageJson()).version}\n`)
      return 0
    }
    if (command === undefined) {
      out.data(HELP)
      return 1
    }
    if (command === "init") return await initCommand(io, out, flags)
    if (command === "sql") return await sqlCommand(io, out, positional[0]!, flags)
    const config = await loadConfig(io, {
      path: valueOf(flags, "config"),
      env: valueOf(flags, "env"),
    })
    ctx = await openContext(config, io)
    if (command === "doctor") return await doctor(ctx, flags)
    if (command === "introspect") return await introspectCommand(ctx, flags)
    return await migrateCommand(ctx, positional[0]!, flags)
  } catch (error) {
    out.error(failureText(error, argv.includes("--verbose")))
    return 1
  } finally {
    await close(ctx, out)
  }
}

async function close(ctx: Context | undefined, out: Output): Promise<void> {
  try {
    await ctx?.close()
  } catch (error) {
    out.warning(`the connection was not closed: ${failureText(error, false)}`)
  }
}
