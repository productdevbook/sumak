import { describe, expect, it } from "vitest"

import { parseArgs } from "../../src/cli/args.ts"
import { CliError } from "../../src/cli/errors.ts"

describe("parseArgs", () => {
  it("splits positional args from the subcommand", () => {
    const r = parseArgs(["migrate", "plan"])
    expect(r.command).toBe("migrate")
    expect(r.positional).toEqual(["plan"])
  })

  it("supports --flag=value", () => {
    const r = parseArgs(["migrate", "--config=custom.ts"])
    expect(r.flags.config).toBe("custom.ts")
  })

  it("supports --flag value (space-separated)", () => {
    const r = parseArgs(["introspect", "--out", "schema.sql"])
    expect(r.flags.out).toBe("schema.sql")
  })

  it("takes --roles as a value on introspect", () => {
    expect(parseArgs(["introspect", "--roles", "a,b"]).flags.roles).toBe("a,b")
    expect(() => parseArgs(["migrate", "--roles", "a"])).toThrow(CliError)
  })

  it("treats a bare --flag as boolean true", () => {
    const r = parseArgs(["migrate", "--help"])
    expect(r.flags.help).toBe(true)
  })

  it("turns --no-flag into { flag: false }", () => {
    const r = parseArgs(["migrate", "--no-transaction"])
    expect(r.flags.transaction).toBe(false)
  })

  it("peeks ahead correctly — a flag followed by another flag is still boolean", () => {
    const r = parseArgs(["migrate", "--help", "--config=x"])
    expect(r.flags.help).toBe(true)
    expect(r.flags.config).toBe("x")
  })

  it("takes --json and --fail-on on migrate only", () => {
    const { flags } = parseArgs(["migrate", "plan", "--json", "--fail-on", "warning"])
    expect(flags).toEqual({ json: true, "fail-on": "warning" })
    expect(() => parseArgs(["migrate", "plan", "--fail-on"])).toThrow("--fail-on needs a value")
    expect(() => parseArgs(["introspect", "--json"])).toThrow(CliError)
  })

  it("never lets a boolean flag consume the subcommand", () => {
    const r = parseArgs(["migrate", "--allow-destructive", "plan"])
    expect(r.command).toBe("migrate")
    expect(r.positional).toEqual(["plan"])
    expect(r.flags["allow-destructive"]).toBe(true)
  })

  it("accepts --flag=true and --flag=false on boolean flags", () => {
    expect(parseArgs(["migrate", "--allow-destructive=true"]).flags["allow-destructive"]).toBe(true)
    expect(parseArgs(["migrate", "--allow-destructive=false"]).flags["allow-destructive"]).toBe(
      false,
    )
    expect(() => parseArgs(["migrate", "--allow-destructive=yes"])).toThrow(
      '--allow-destructive takes true or false, got "yes"',
    )
  })

  it("finds the command after a global value flag", () => {
    const r = parseArgs(["--config", "x.ts", "migrate", "--allow-destructive", "plan"])
    expect(r.command).toBe("migrate")
    expect(r.positional).toEqual(["plan"])
    expect(r.flags.config).toBe("x.ts")
  })

  it("rejects an unknown flag and suggests the closest one", () => {
    expect(() => parseArgs(["migrate", "--allow-destrucive"])).toThrow(CliError)
    expect(() => parseArgs(["migrate", "--allow-destrucive"])).toThrow(
      "unknown flag --allow-destrucive (did you mean --allow-destructive?)",
    )
    expect(() => parseArgs(["migrate", "--zzzzzzzz"])).toThrow(/^unknown flag --zzzzzzzz$/)
  })

  it("takes --recreate-views on migrate, and --force on introspect", () => {
    expect(parseArgs(["migrate", "plan", "--recreate-views"]).flags).toEqual({
      "recreate-views": true,
    })
    expect(parseArgs(["migrate", "push", "--no-recreate-views"]).flags).toEqual({
      "recreate-views": false,
    })
    expect(parseArgs(["introspect", "--force"]).flags).toEqual({ force: true })
    expect(() => parseArgs(["migrate", "--force"])).toThrow("unknown flag --force")
  })

  it("rejects a flag that belongs to another command", () => {
    expect(() => parseArgs(["migrate", "--out", "a.sql"])).toThrow("unknown flag --out")
  })

  it("fails a value flag that has no value", () => {
    expect(() => parseArgs(["introspect", "--out"])).toThrow("--out needs a value")
    expect(() => parseArgs(["introspect", "--out", "--allow-destructive"])).toThrow(
      "--out needs a value",
    )
    expect(() => parseArgs(["introspect", "--out="])).toThrow("--out needs a value")
  })

  it("returns command: undefined for empty argv", () => {
    const r = parseArgs([])
    expect(r.command).toBeUndefined()
    expect(r.positional).toEqual([])
    expect(r.flags).toEqual({})
  })
})
