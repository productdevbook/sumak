import { editDistance } from "../utils/edit-distance.ts"
import { CliError } from "./errors.ts"

export interface ParsedArgs {
  readonly command?: string
  readonly positional: readonly string[]
  readonly flags: Readonly<Record<string, string | boolean>>
}

type FlagKind = "boolean" | "value"
type FlagSpec = Readonly<Record<string, FlagKind>>

const GLOBAL_FLAGS: FlagSpec = { config: "value", help: "boolean" }

const COMMAND_FLAGS: Readonly<Record<string, FlagSpec>> = {
  migrate: {
    name: "value",
    "allow-destructive": "boolean",
    "allow-unordered": "boolean",
    transaction: "boolean",
    lock: "boolean",
    "recreate-views": "boolean",
    against: "value",
    shadow: "boolean",
    through: "value",
    "drop-manual": "boolean",
    json: "boolean",
    "fail-on": "value",
  },
  introspect: { out: "value", print: "boolean", force: "boolean", casing: "value", roles: "value" },
}

function findCommand(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith("--")) return arg
    if (!arg.includes("=") && GLOBAL_FLAGS[arg.slice(2)] === "value") i++
  }
  return undefined
}

function specFor(command: string | undefined): Record<string, FlagKind> {
  const known = command === undefined ? undefined : COMMAND_FLAGS[command]
  if (known) return { ...GLOBAL_FLAGS, ...known }
  return Object.assign({}, GLOBAL_FLAGS, ...Object.values(COMMAND_FLAGS))
}

function unknownFlag(name: string, spec: FlagSpec): CliError {
  let best: string | undefined
  let bestDistance = 3
  for (const candidate of Object.keys(spec)) {
    const d = editDistance(name, candidate)
    if (d < bestDistance) {
      best = candidate
      bestDistance = d
    }
  }
  const hint = best === undefined ? "" : ` (did you mean --${best}?)`
  return new CliError("SUMAK_CLI_USAGE", `unknown flag --${name}${hint}`)
}

/**
 * Argv parser driven by the flags each command declares. A boolean flag never consumes the
 * next token; a value flag always does and fails without one. `--flag=true|false` is accepted
 * for boolean flags and `--no-flag` turns one off. Unknown flags throw a `CliError`.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const spec = specFor(findCommand(argv))
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (!arg.startsWith("--")) {
      positional.push(arg)
      continue
    }
    const body = arg.slice(2)
    const eq = body.indexOf("=")
    const name = eq >= 0 ? body.slice(0, eq) : body
    const inline = eq >= 0 ? body.slice(eq + 1) : undefined

    if (inline === undefined && name.startsWith("no-") && spec[name.slice(3)] === "boolean") {
      flags[name.slice(3)] = false
      continue
    }
    const kind = spec[name]
    if (kind === undefined) throw unknownFlag(name, spec)

    if (kind === "boolean") {
      if (inline === undefined || inline === "true") flags[name] = true
      else if (inline === "false") flags[name] = false
      else throw new CliError("SUMAK_CLI_USAGE", `--${name} takes true or false, got "${inline}"`)
      continue
    }

    if (inline !== undefined) {
      if (inline === "") throw new CliError("SUMAK_CLI_USAGE", `--${name} needs a value`)
      flags[name] = inline
      continue
    }
    const next = argv[i + 1]
    if (next === undefined || next.startsWith("--")) {
      throw new CliError("SUMAK_CLI_USAGE", `--${name} needs a value`)
    }
    flags[name] = next
    i++
  }

  return {
    command: positional[0],
    positional: positional.slice(1),
    flags,
  }
}
