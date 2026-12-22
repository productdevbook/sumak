import type { Flags } from "../../src/cli/args.ts"
import { migrateCommand } from "../../src/cli/commands/migrate.ts"
import type { CliEnvironment } from "../../src/cli/config.ts"
import { openContext } from "../../src/cli/context.ts"
import { processIo } from "../../src/cli/io.ts"
import type { CliIo } from "../../src/cli/io.ts"
import { mssqlDialect } from "../../src/dialect/mssql.ts"
import { mysqlDialect } from "../../src/dialect/mysql.ts"
import { pgDialect } from "../../src/dialect/pg.ts"
import { sqliteDialect } from "../../src/dialect/sqlite.ts"
import type { Dialect } from "../../src/dialect/types.ts"
import type { Driver } from "../../src/driver/types.ts"
import type { Schema } from "../../src/schema/define-schema.ts"
import { sumak } from "../../src/sumak.ts"
import type { SQLDialect } from "../../src/types.ts"
import { mockDriver } from "../helpers/driver.ts"

export type AnySchema = Schema<any>

/** The repository in a form an import inside a generated config takes on Windows too. */
export const ROOT = process.cwd().replaceAll("\\", "/")

const DIALECTS: Record<SQLDialect, () => Dialect> = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  sqlite: () => sqliteDialect(),
  mssql: () => mssqlDialect(),
}

/** A driver no statement may reach. */
export const noDatabase = (dialect: SQLDialect): Driver => {
  const fail = async (): Promise<never> => {
    throw new Error("a database was opened")
  }
  return mockDriver(dialect, { connection: "single", query: fail, execute: fail })
}

export interface CliConfigOptions extends CliEnvironment {
  readonly dialect: SQLDialect | Dialect
  readonly schema: () => AnySchema
  readonly driver?: () => Driver
}

/** `defineConfig({ db })` for a test: the instance is built when a command asks for it. */
export function cliConfig({ dialect, schema, driver, ...rest }: CliConfigOptions): CliEnvironment {
  const value = typeof dialect === "string" ? DIALECTS[dialect]() : dialect
  return {
    db: () =>
      sumak({
        dialect: value,
        schema: schema(),
        driver: driver?.() ?? noDatabase(value.name),
      }),
    ...rest,
  }
}

/** Runs one `sumak migrate` subcommand and leaves the driver open, which the test still needs. */
export async function runMigrate(
  config: CliEnvironment,
  sub: string,
  flags: Flags = {},
  io: CliIo = processIo(),
): Promise<number> {
  return migrateCommand(await openContext(config, io), sub, flags)
}

export interface RecordingIo extends CliIo {
  out: string
  err: string
  readonly questions: string[]
}

/** An `io` that keeps what is written and answers each question with the next of `answers`. */
export function recordingIo(
  over: Partial<Omit<CliIo, "stdout" | "stderr" | "prompt">> & {
    readonly answers?: readonly string[]
    /** Runs while a question is open. */
    readonly onQuestion?: () => void
  } = {},
): RecordingIo {
  const { answers = [], onQuestion, ...rest } = over
  const io: RecordingIo = {
    out: "",
    err: "",
    questions: [],
    stdout: { write: (chunk) => (io.out += chunk) },
    stderr: { write: (chunk) => (io.err += chunk) },
    isTTY: false,
    env: {},
    cwd: process.cwd(),
    prompt: async (question) => {
      io.questions.push(question)
      onQuestion?.()
      return answers[io.questions.length - 1] ?? ""
    },
    ...rest,
  }
  return io
}
