import { resolve } from "node:path"

import { InvalidConfigError } from "../errors.ts"
import { MigrationWouldFailError } from "../migrate/data-checks.ts"
import {
  MigrationChecksumError,
  MigrationFileError,
  MigrationHistoryError,
} from "../migrate/file-errors.ts"
import { MigrationStepError } from "../migrate/runner.ts"
import { parseArgs } from "./args.ts"
import { introspectCommand } from "./commands/introspect.ts"
import { migrateCommand } from "./commands/migrate.ts"
import { CliError, errorText } from "./errors.ts"
import { loadConfig } from "./load-config.ts"

/**
 * Entry point for the `sumak` CLI. Exported separately from the shebang
 * wrapper (`bin/sumak.mjs`) so it's testable in-process.
 *
 * Synopsis:
 *   sumak <command> [options]
 *
 * Commands:
 *   migrate <subcommand>  write and apply migration files, or push the schema
 *   introspect            read the DB, emit a sumak schema file
 *
 * Global options:
 *   --config <path>       path to sumak config (default: ./sumak.config.ts)
 *   --help                print this help
 */
export async function runCli(argv: readonly string[]): Promise<number> {
  try {
    const args = parseArgs(argv)

    if (args.flags.help === true || args.command === "help" || args.command === undefined) {
      printHelp()
      return args.flags.help === true || args.command ? 0 : 1
    }

    if (args.command === "generate") {
      throw new CliError(
        "SUMAK_CLI_USAGE",
        "`sumak generate` is gone: `sumak migrate generate --name <name>` writes a migration file, `sumak migrate plan` prints the SQL.",
      )
    }

    const configPath = resolve(
      process.cwd(),
      typeof args.flags.config === "string" ? args.flags.config : "sumak.config.ts",
    )

    const config = await loadConfig(configPath)
    const forwardedArgs = { flags: args.flags, positional: args.positional }
    switch (args.command) {
      case "migrate":
        return await migrateCommand(config, forwardedArgs)
      case "introspect":
        await introspectCommand(config, forwardedArgs)
        return 0
      default:
        throw new CliError(
          "SUMAK_CLI_USAGE",
          `Unknown command: ${args.command}. Run \`sumak help\` for usage.`,
        )
    }
  } catch (err) {
    if (EXPECTED.some((type) => err instanceof type)) {
      process.stderr.write(`error: ${errorText(err)}\n`)
      return 1
    }
    throw err
  }
}

const EXPECTED = [
  CliError,
  InvalidConfigError,
  MigrationChecksumError,
  MigrationFileError,
  MigrationHistoryError,
  MigrationStepError,
  MigrationWouldFailError,
]

function printHelp(): void {
  process.stdout.write(
    `sumak — type-safe SQL query builder & migration tool

Usage:
  sumak <command> [options]

Commands:
  migrate generate      write a migration file from the schema; opens no database
  migrate up            apply the pending migration files
  migrate status        list the files as applied, pending, failed, modified or missing
  migrate check         check the files, the snapshots and the schema without a database
  migrate verify        run the pending files in a transaction and roll it back
  migrate hash          rewrite sumak.sum after a file was edited or added by hand
  migrate baseline      take over a database that has its tables already
  migrate squash        put one baseline in the place of the older files
  migrate push          change the live database to the schema, without files
  migrate plan          print what migrate push would run
  introspect            read the live database, emit a sumak schema file

Options:
  --config <path>       path to sumak.config.ts (default ./sumak.config.ts)
  --name <name>         name of the file migrate generate writes: a-z, 0-9 and _
  --out <path>          output file override (introspect)
  --force               overwrite the file introspect writes when it exists
  --print               force stdout even when outFile is set (introspect)
  --casing <mode>       auto | snake_case | none: how introspect writes column keys (default auto)
  --roles <a,b>         PostgreSQL: introspect also reads these roles and their grants
  --allow-destructive   permit statements that drop or narrow (migrate generate / push)
  --against live        migrate check: compare the live database with the newest snapshot
  --shadow              migrate verify: apply every file to the empty database migrate.shadow
  --through <id>        migrate squash: the last file the baseline replaces
  --drop-manual         migrate squash: leave out what was written by hand
  --allow-unordered     let migrate up apply a file older than an applied one
  --recreate-views      migrate push / plan: drop and create again each existing view that cannot be
                        compared (views on MySQL and MariaDB, materialized views on PostgreSQL)
  --no-transaction      disable the BEGIN/COMMIT wrapper around migrate push
                        (on sqlite only together with --no-lock)
  --no-lock             skip the migration lock during migrate up and migrate push
  --json                migrate plan: print the plan as one JSON document
  --fail-on warning     migrate plan / generate: exit 1 when the plan has a warning
  --help                print this help

Exit codes:
  0 done, 1 error or a warning with --fail-on warning,
  2 migrate check or migrate verify --shadow found a difference

Examples:
  sumak migrate generate --name add_posts
  sumak migrate check
  sumak migrate up
  sumak migrate push --allow-destructive
  sumak introspect --out src/schema.generated.ts
`,
  )
}
