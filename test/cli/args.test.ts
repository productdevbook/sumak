import { describe, expect, it } from "vitest"

import { parseArgs } from "../../src/cli/args.ts"
import { CliError } from "../../src/cli/errors.ts"

const refuses = (argv: readonly string[], message: string | RegExp): void => {
  expect(() => parseArgs(argv)).toThrow(CliError)
  expect(() => parseArgs(argv)).toThrow(message)
}

describe("parseArgs", () => {
  it("splits the subcommand from the command", () => {
    const r = parseArgs(["migrate", "plan"])
    expect(r.command).toBe("migrate")
    expect(r.positional).toEqual(["plan"])
  })

  it("supports --flag=value and --flag value", () => {
    expect(parseArgs(["introspect", "--config=custom.ts"]).flags.config).toBe("custom.ts")
    expect(parseArgs(["introspect", "--out", "schema.sql"]).flags.out).toBe("schema.sql")
  })

  it("takes the global flags before and after the command", () => {
    for (const argv of [
      ["--config", "x.ts", "--env", "prod", "--verbose", "migrate", "status"],
      ["migrate", "--config", "x.ts", "status", "--env=prod", "--verbose"],
    ]) {
      expect(parseArgs(argv)).toEqual({
        command: "migrate",
        positional: ["status"],
        flags: { config: "x.ts", env: "prod", verbose: true },
      })
    }
  })

  it("reads --help, -h and --version anywhere", () => {
    expect(parseArgs(["-h"]).flags).toEqual({ help: true })
    expect(parseArgs(["migrate", "--help"]).flags).toEqual({ help: true })
    expect(parseArgs(["migrate", "plan", "-h"]).flags).toEqual({ help: true })
    expect(parseArgs(["--version"]).flags).toEqual({ version: true })
  })

  it("turns --no-flag into { flag: false }", () => {
    expect(parseArgs(["migrate", "push", "--no-transaction"]).flags).toEqual({ transaction: false })
    expect(parseArgs(["migrate", "push", "--no-recreate-views"]).flags).toEqual({
      "recreate-views": false,
    })
  })

  it("never lets a boolean flag consume the subcommand", () => {
    const r = parseArgs(["migrate", "--allow-destructive", "plan"])
    expect(r.positional).toEqual(["plan"])
    expect(r.flags).toEqual({ "allow-destructive": true })
  })

  it("accepts --flag=true and --flag=false on boolean flags", () => {
    const flag = (text: string) => parseArgs(["migrate", "push", text]).flags["allow-destructive"]
    expect(flag("--allow-destructive=true")).toBe(true)
    expect(flag("--allow-destructive=false")).toBe(false)
    refuses(
      ["migrate", "push", "--allow-destructive=yes"],
      '--allow-destructive takes true or false, got "yes"',
    )
  })

  it("rejects an unknown flag and suggests the closest one", () => {
    refuses(
      ["migrate", "push", "--allow-destrucive"],
      "unknown flag --allow-destrucive (did you mean --allow-destructive?)",
    )
    refuses(["migrate", "push", "--zzzzzzzz"], /^unknown flag --zzzzzzzz$/)
    refuses(["--confg", "x"], "unknown flag --confg (did you mean --config?)")
    refuses(["migrate", "push", "--constructor"], "unknown flag --constructor")
  })

  it("quotes a word that is not a plain one and cuts it", () => {
    refuses(["fro\nbnicate"], 'Unknown command: "fro\\nbnicate".')
    refuses(["migrate", "a b"], 'Unknown migrate subcommand: "a b".')
    refuses(["migrate", "push", `--${"z".repeat(100)}`], `unknown flag "--${"z".repeat(78)}…"`)
    refuses(["introspect", "us\u001Bers"], 'unexpected argument "us\\u001bers"')
  })

  it("rejects a flag of another command, and says which subcommands take it", () => {
    refuses(["migrate", "plan", "--print"], /^--print is not a flag of migrate plan$/)
    refuses(["introspect", "--json"], /^--json is not a flag of introspect$/)
    refuses(
      ["migrate", "status", "--no-lock"],
      "--no-lock is not a flag of migrate status; it is one of migrate up, push",
    )
  })

  it("rejects an extra word and a single dash", () => {
    refuses(["migrate", "up", "prod"], "unexpected argument prod")
    refuses(["introspect", "users"], "unexpected argument users")
    refuses(["migrate", "push", "-y"], "unknown flag -y")
    refuses(["migrate", "push", "-"], "unknown flag -")
  })

  it("fails a value flag that has no value", () => {
    refuses(["introspect", "--out"], "--out needs a value")
    refuses(["introspect", "--out", "--force"], "--out needs a value")
    refuses(["introspect", "--out", "-x"], "--out needs a value")
    refuses(["introspect", "--out="], "--out needs a value")
    expect(parseArgs(["introspect", "--out=-x"]).flags.out).toBe("-x")
  })

  it("fails a value flag that is given twice", () => {
    refuses(["introspect", "--out", "a", "--out=b"], "--out is given twice")
  })

  it("takes --offline on doctor", () => {
    expect(parseArgs(["doctor", "--offline"])).toEqual({
      command: "doctor",
      positional: [],
      flags: { offline: true },
    })
    refuses(["migrate", "plan", "--offline"], /^--offline is not a flag of migrate plan$/)
  })

  it("collects a flag that may repeat", () => {
    const argv = ["--rename", "a.b=c", "--no-rename", "a.d", "--rename=a.e=f"]
    for (const sub of ["generate", "push", "plan"]) {
      expect(parseArgs(["migrate", sub, ...argv]).flags).toEqual({
        rename: ["a.b=c", "a.e=f"],
        "no-rename": ["a.d"],
      })
    }
    refuses(["migrate", "up", "--rename", "a.b=c"], "it is one of migrate generate, push, plan")
  })

  it("takes only global flags before the command", () => {
    refuses(["--out", "x", "introspect"], "put --out after the command")
  })

  it("reports an unknown command before its flags", () => {
    refuses(["frobnicate", "--nope"], "Unknown command: frobnicate. Run `sumak help` for usage.")
    refuses(["migrate", "--nope", "down"], "Unknown migrate subcommand: down")
  })

  it("needs a subcommand of migrate", () => {
    refuses(["migrate"], "migrate needs a subcommand. Expected generate, up, status")
    refuses(["migrate", "--no-lock"], "migrate needs a subcommand")
  })

  it("reads the subcommands of sql, each with its own flags", () => {
    expect(parseArgs(["sql", "types", "--check", "--tsconfig", "tsconfig.app.json"])).toEqual({
      command: "sql",
      positional: ["types"],
      flags: { check: true, tsconfig: "tsconfig.app.json" },
    })
    refuses(["sql"], "sql needs a subcommand. Expected check, types, build.")
    refuses(["sql", "push"], "Unknown sql subcommand: push")
    refuses(
      ["sql", "build", "--check"],
      "--check is not a flag of sql build; it is one of sql types",
    )
  })

  it("returns command: undefined for empty argv", () => {
    expect(parseArgs([])).toEqual({ positional: [], flags: {} })
  })
})
