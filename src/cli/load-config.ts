import { access } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { installText } from "./clients.ts"
import type { CliConfig, CliEnvironment } from "./config.ts"
import { CliError } from "./errors.ts"
import type { CliIo } from "./io.ts"
import { packageJson } from "./package-json.ts"

export const CONFIG_NAMES = [
  "sumak.config.ts",
  "sumak.config.mts",
  "sumak.config.js",
  "sumak.config.mjs",
]
const REMOVED = ["dialect", "driver", "schema", "outFile"]

const wrong = (message: string, cause?: unknown): CliError =>
  new CliError("SUMAK_CLI_CONFIG", message, cause === undefined ? {} : { cause })

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  )

/**
 * Load the config of a command: the file of `--config`, else of the environment variable
 * `SUMAK_CONFIG`, else the only `sumak.config.*` of the working directory, with the keys of
 * `environments[env]` over its own. There is no TypeScript loader: Node 22.18, Bun and Deno strip
 * the types themselves.
 */
export async function loadConfig(
  io: Pick<CliIo, "cwd" | "env">,
  options: { readonly path?: string | undefined; readonly env?: string | undefined } = {},
): Promise<CliEnvironment> {
  const given = options.path ?? (io.env.SUMAK_CONFIG || undefined)
  const path = given === undefined ? await findConfig(io.cwd) : resolve(io.cwd, given)
  if (!(await exists(path))) throw wrong(`there is no config at ${path}`)

  let mod: { readonly default?: unknown }
  try {
    mod = (await import(pathToFileURL(path).href)) as { readonly default?: unknown }
  } catch (cause) {
    const { peerDependencies } = await packageJson()
    throw wrong(loadFailure(path, cause, process.version, peerDependencies), cause)
  }
  const config = mod.default
  if (config === null || typeof config !== "object") {
    throw wrong(`${path} must export defineConfig({ db }) as its default`)
  }
  assertConfig(config, path)
  const environment = selectEnvironment(config as CliConfig, options.env)
  assertConfig(environment, path)
  return environment
}

async function findConfig(cwd: string): Promise<string> {
  const paths = CONFIG_NAMES.map((name) => resolve(cwd, name))
  const found = await Promise.all(paths.map(exists))
  const [first, second] = CONFIG_NAMES.filter((_, i) => found[i])
  if (first === undefined) {
    throw wrong(
      `there is no config in ${cwd}: ${CONFIG_NAMES.join(", ")}. \`sumak init\` writes one; --config <path> names another`,
    )
  }
  if (second !== undefined) {
    throw wrong(`${cwd} has ${first} and ${second}; delete one, or pass --config <path>`)
  }
  return resolve(cwd, first)
}

/** The keys of one environment over those of the config: whole keys, nothing is merged. */
export function selectEnvironment(config: CliConfig, name?: string): CliEnvironment {
  const { environments = {}, ...base } = config
  if (name === undefined) return base
  if (!Object.hasOwn(environments, name)) {
    const names = Object.keys(environments)
    throw wrong(
      `the config has no environment ${name}; ${names.length === 0 ? "it has none" : `it has ${names.join(", ")}`}`,
    )
  }
  return { ...base, ...environments[name] }
}

function assertConfig(config: object, path: string): void {
  if (REMOVED.some((key) => (config as Record<string, unknown>)[key] !== undefined)) {
    throw wrong("the config takes the app's sumak instance since 0.9: defineConfig({ db })")
  }
  const { migrate } = config as { readonly migrate?: Record<string, unknown> }
  for (const key of ["driver", "shadow"]) {
    if (migrate?.[key] === undefined || typeof migrate[key] === "function") continue
    throw wrong(`${path}: \`migrate.${key}\` must be a function that returns a driver`)
  }
}

/** What to do about an error of `import()`, by the code Node gives it. */
export function loadFailure(
  path: string,
  cause: unknown,
  version: string,
  clients: Readonly<Record<string, string>> = {},
): string {
  const { code } = (cause ?? {}) as { readonly code?: unknown }
  const message = cause instanceof Error ? cause.message : String(cause)
  const line = message.split("\n").find((l) => l.trim() !== "") ?? ""
  const hint = loadHint(path, code, message, clients)
  return `cannot load ${path} on Node ${version}: ${line}${hint === "" ? "" : `\n${hint}`}`
}

function loadHint(
  path: string,
  code: unknown,
  message: string,
  clients: Readonly<Record<string, string>>,
): string {
  if (/'bun(?::\w*)?'/.test(message))
    return "the config imports a module of Bun: run bunx --bun sumak"
  switch (code) {
    case "ERR_UNKNOWN_FILE_EXTENSION":
      return /\.m?ts$/.test(path)
        ? "use Node 22.18 or later, set NODE_OPTIONS=--experimental-strip-types, or write the config as .mjs"
        : ""
    case "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX":
    case "ERR_INVALID_TYPESCRIPT_SYNTAX":
      return "Node only strips types: remove enum, namespace and parameter properties, or write the config as .mjs"
    case "ERR_MODULE_NOT_FOUND": {
      const [, client] =
        /Cannot find (?:package|module) '((?:@[^/']+\/)?[^/']+)/.exec(message) ?? []
      if (client !== undefined && Object.hasOwn(clients, client)) {
        return installText(client, clients)
      }
      return /Cannot find module .* imported from .*\.[cm]?ts\b/.test(message)
        ? "relative imports need the file extension (./schema.ts)"
        : ""
    }
    default:
      return ""
  }
}
