import { quote } from "../utils/quote.ts"
import { closest } from "../utils/suggest.ts"
import { CliError } from "./errors.ts"

/** A flag that may repeat gives a list. */
export type Flags = Readonly<Record<string, string | boolean | readonly string[]>>

export interface ParsedArgs {
  readonly command?: string
  readonly positional: readonly string[]
  readonly flags: Flags
}

type FlagKind = "boolean" | "value" | "list"
type FlagSpec = Readonly<Record<string, FlagKind>>

const GLOBAL_FLAGS: FlagSpec = {
  config: "value",
  env: "value",
  verbose: "boolean",
  help: "boolean",
  version: "boolean",
}

const COMMANDS: Readonly<Record<string, FlagSpec>> = {
  help: {},
  doctor: { offline: "boolean" },
  init: { dialect: "value", driver: "value", force: "boolean" },
  introspect: {
    out: "value",
    print: "boolean",
    check: "boolean",
    force: "boolean",
    casing: "value",
    roles: "value",
  },
}

const RENAMES: FlagSpec = { rename: "list", "rename-table": "list", "no-rename": "list" }

const MIGRATE: Readonly<Record<string, FlagSpec>> = {
  generate: { name: "value", "allow-destructive": "boolean", "fail-on": "value", ...RENAMES },
  up: { yes: "boolean", lock: "boolean", "allow-unordered": "boolean" },
  status: {},
  check: { against: "value" },
  hash: {},
  verify: { shadow: "boolean" },
  baseline: {},
  squash: { through: "value", "drop-manual": "boolean" },
  push: {
    "allow-destructive": "boolean",
    yes: "boolean",
    transaction: "boolean",
    lock: "boolean",
    "recreate-views": "boolean",
    ...RENAMES,
  },
  plan: {
    "allow-destructive": "boolean",
    "recreate-views": "boolean",
    json: "boolean",
    check: "boolean",
    "fail-on": "value",
    ...RENAMES,
  },
}

const SQL: Readonly<Record<string, FlagSpec>> = {
  check: { tsconfig: "value" },
  types: { tsconfig: "value", check: "boolean" },
  build: { tsconfig: "value" },
}

/** The commands with subcommands. */
const GROUPS: Readonly<Record<string, Readonly<Record<string, FlagSpec>>>> = {
  migrate: MIGRATE,
  sql: SQL,
}

const ALL_COMMANDS: FlagSpec = Object.assign(
  {},
  ...Object.values(MIGRATE),
  ...Object.values(SQL),
  ...Object.values(COMMANDS),
)

/** A word of the command line in a message: as typed, or quoted when it is not a plain one. */
const word = (text: string): string => (/^[\w./=@:-]{1,80}$/.test(text) ? text : quote(text))

const usage = (message: string): CliError => new CliError("SUMAK_CLI_USAGE", message)

const kindOf = (spec: FlagSpec, name: string): FlagKind | undefined =>
  Object.hasOwn(spec, name) ? spec[name] : undefined

interface Token {
  readonly name: string
  readonly inline: string | undefined
}

/** The flag a token is, or undefined for a bare word. */
function flagToken(arg: string): Token | undefined {
  if (!arg.startsWith("-")) return undefined
  if (arg === "-h") return { name: "help", inline: undefined }
  if (!arg.startsWith("--")) throw usage(`unknown flag ${word(arg)}`)
  const body = arg.slice(2)
  const eq = body.indexOf("=")
  return eq < 0
    ? { name: body, inline: undefined }
    : { name: body.slice(0, eq), inline: body.slice(eq + 1) }
}

/** The kind of a flag, also written `--no-flag`. */
function lookup(
  spec: FlagSpec,
  { name, inline }: Token,
): { readonly key: string; readonly kind: FlagKind; readonly negated: boolean } | undefined {
  const kind = kindOf(spec, name)
  if (kind !== undefined) return { key: name, kind, negated: false }
  const key = name.startsWith("no-") ? name.slice(3) : ""
  if (inline === undefined && kindOf(spec, key) === "boolean") {
    return { key, kind: "boolean", negated: true }
  }
  return undefined
}

function unknownFlag(token: Token, spec: FlagSpec): CliError {
  const best = closest(token.name, Object.keys(spec))
  const hint = best === undefined ? "" : ` (did you mean --${best}?)`
  return usage(`unknown flag ${word(`--${token.name}`)}${hint}`)
}

function foreignFlag(token: Token, spec: FlagSpec, command: string, sub?: string): CliError {
  if (lookup(ALL_COMMANDS, token) === undefined) return unknownFlag(token, spec)
  const group = GROUPS[command] ?? {}
  const takes = Object.keys(group).filter((c) => lookup(group[c]!, token) !== undefined)
  const hint =
    sub === undefined || takes.length === 0 ? "" : `; it is one of ${command} ${takes.join(", ")}`
  const where = sub === undefined ? command : `${command} ${sub}`
  return usage(`--${token.name} is not a flag of ${where}${hint}`)
}

/** The position of the first bare word from `start`, over the flags of `spec` and their values. */
function nextWord(
  argv: readonly string[],
  start: number,
  spec: FlagSpec,
  onOther: (token: Token) => void,
): number | undefined {
  for (let i = start; i < argv.length; i++) {
    const token = flagToken(argv[i]!)
    if (token === undefined) return i
    const found = lookup(spec, token)
    if (found === undefined) onOther(token)
    else if (found.kind !== "boolean" && token.inline === undefined) i++
  }
  return undefined
}

/**
 * Argv parser driven by the flags each command and each subcommand declares. A boolean
 * flag never consumes the next token; a value flag always does and fails without one.
 * `--flag=true|false` is accepted for boolean flags and `--no-flag` turns one off. Whatever the
 * command does not take throws a `CliError`.
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const at = nextWord(argv, 0, GLOBAL_FLAGS, (token) => {
    if (lookup(ALL_COMMANDS, token) === undefined) throw unknownFlag(token, GLOBAL_FLAGS)
    throw usage(`put --${token.name} after the command`)
  })
  if (at === undefined) return { positional: [], flags: readFlags(argv, GLOBAL_FLAGS, []) }

  const command = argv[at]!
  if (command === "generate") {
    throw usage(
      "`sumak generate` is gone: `sumak migrate generate --name <name>` writes a migration file, `sumak migrate plan` prints the SQL.",
    )
  }
  const group = Object.hasOwn(GROUPS, command) ? GROUPS[command] : undefined
  if (group === undefined) {
    if (!Object.hasOwn(COMMANDS, command)) {
      throw usage(`Unknown command: ${word(command)}. Run \`sumak help\` for usage.`)
    }
    const flags = readFlags(argv, { ...GLOBAL_FLAGS, ...COMMANDS[command] }, [at], command)
    return { command, positional: [], flags }
  }

  const subAt = nextWord(argv, at + 1, { ...GLOBAL_FLAGS, ...ALL_COMMANDS }, () => {})
  const sub = subAt === undefined ? undefined : argv[subAt]!
  if (sub === undefined || !Object.hasOwn(group, sub)) {
    if (sub === undefined && argv.some((arg) => arg === "--help" || arg === "-h")) {
      return { command, positional: [], flags: { help: true } }
    }
    const given =
      sub === undefined
        ? `${command} needs a subcommand`
        : `Unknown ${command} subcommand: ${word(sub)}`
    throw usage(`${given}. Expected ${Object.keys(group).join(", ")}.`)
  }
  const spec = { ...GLOBAL_FLAGS, ...group[sub] }
  return { command, positional: [sub], flags: readFlags(argv, spec, [at, subAt!], command, sub) }
}

function readFlags(
  argv: readonly string[],
  spec: FlagSpec,
  words: readonly number[],
  command = "",
  sub?: string,
): Flags {
  const flags: Record<string, string | boolean | readonly string[]> = {}
  for (let i = 0; i < argv.length; i++) {
    if (words.includes(i)) continue
    const token = flagToken(argv[i]!)
    if (token === undefined) throw usage(`unexpected argument ${word(argv[i]!)}`)
    const { name, inline } = token
    const found = lookup(spec, token)
    if (found === undefined) throw foreignFlag(token, spec, command, sub)
    const { key, kind, negated } = found

    if (kind === "boolean") {
      if (inline !== undefined && inline !== "true" && inline !== "false") {
        throw usage(`--${name} takes true or false, got ${quote(inline)}`)
      }
      flags[key] = !negated && inline !== "false"
      continue
    }
    const value = inline ?? argv[++i]
    if (value === undefined || value === "" || (inline === undefined && value.startsWith("-"))) {
      throw usage(`--${name} needs a value`)
    }
    const before = flags[key]
    if (kind === "list") flags[key] = [...(Array.isArray(before) ? before : []), value]
    else if (before === undefined) flags[key] = value
    else throw usage(`--${name} is given twice`)
  }
  return flags
}

/** The one value of a flag that takes one. */
export function valueOf(flags: Flags, name: string): string | undefined {
  const value = flags[name]
  return typeof value === "string" ? value : undefined
}
