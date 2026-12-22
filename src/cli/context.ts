import type { Driver } from "../driver/types.ts"
import type { SchemaLike } from "../migrate/diff.ts"
import { Sumak, sumak } from "../sumak.ts"
import type { SQLDialect } from "../types.ts"
import type { CliEnvironment } from "./config.ts"
import { CliError } from "./errors.ts"
import type { CliIo } from "./io.ts"
import { createOutput } from "./output.ts"
import type { Output } from "./output.ts"

/** What a command works on: the chosen config, its output, and the databases it may open. */
export interface Context {
  readonly io: CliIo
  readonly out: Output
  readonly config: CliEnvironment
  readonly dialect: SQLDialect
  readonly desired: SchemaLike
  /** The CLI's own instance, without a driver and without the app's plugins, hooks and `onQuery`. */
  readonly offline: Sumak<any, any>
  /** The driver of the app's instance, when it has one. */
  readonly appDriver: Driver | undefined
  /** The same on `migrate.driver`, else on the driver of the app's instance. */
  connect(): Promise<Sumak<any, any>>
  /** The same on `migrate.shadow`. */
  connectShadow(): Promise<Sumak<any, any>>
  close(): Promise<void>
}

export const needsDriver = (): CliError =>
  new CliError(
    "SUMAK_CLI_CONFIG",
    "this command needs a database, and the sumak instance of the config has no driver",
  )

/** Build the app's instance of the config and take its dialect, its schema and its driver. */
export async function openContext(config: CliEnvironment, io: CliIo): Promise<Context> {
  const app: unknown = typeof config.db === "function" ? await config.db() : config.db
  if (!(app instanceof Sumak)) {
    throw new CliError(
      "SUMAK_CLI_CONFIG",
      "the config takes the app's sumak instance: defineConfig({ db }), where db is a sumak() instance or a function that returns one",
    )
  }
  const { dialect, definition } = app as Sumak<any, any>
  const appDriver = app.driverOrNull()
  const opened: Sumak<any, any>[] = [app]
  const own = (driver?: Driver): Sumak<any, any> =>
    sumak({ dialect, schema: definition, ...(driver === undefined ? {} : { driver }) })
  const open = async (driver: Driver): Promise<Sumak<any, any>> => {
    const db = own(driver)
    opened.push(db)
    return db
  }
  let connected: Promise<Sumak<any, any>> | undefined

  return {
    io,
    out: createOutput(io),
    config,
    dialect: dialect.name,
    desired: definition,
    offline: own(),
    appDriver,
    connect: () =>
      (connected ??= (async () => {
        const driver = config.migrate?.driver ? await config.migrate.driver() : appDriver
        if (driver === undefined) throw needsDriver()
        return open(driver)
      })()),
    async connectShadow() {
      if (config.migrate?.shadow === undefined) {
        throw new CliError(
          "SUMAK_CLI_CONFIG",
          "migrate verify --shadow needs migrate.shadow in the config, a driver for an empty database",
        )
      }
      return open(await config.migrate.shadow())
    },
    async close() {
      for (const db of opened) await db.close()
    },
  }
}
