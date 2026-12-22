import { describe, expect, it } from "vitest"

import { createOutput } from "../../src/cli/output.ts"
import { withoutSecrets } from "../../src/cli/secrets.ts"
import { recordingIo } from "./cli-config.ts"

describe("withoutSecrets", () => {
  it.each([
    ["postgres://app:hunter2@db:5432/x refused", "postgres://***@db:5432/x refused"],
    ['Invalid URL "mysql://app:p@ss/w@db/x"', 'Invalid URL "mysql://***@db/x"'],
    ["https://app:hunter2@host/x", "https://***@host/x"],
    ["libsql://db.turso.io?authToken=eyJ.a-b&tls=1", "libsql://db.turso.io?authToken=***&tls=1"],
    [
      "Server=db;User Id=sa;Password=hunter2;Encrypt=true",
      "Server=db;User Id=sa;Password=***;Encrypt=true",
    ],
    ["Server=db;Password={a;b};Encrypt=true", "Server=db;Password=***;Encrypt=true"],
    ["{ user: 'sa', password: 'hunter2' }", "{ user: 'sa', password: *** }"],
  ])("%s", (text, shown) => {
    expect(withoutSecrets(text)).toBe(shown)
  })

  it.each([
    'password authentication failed for user "app"',
    "connect ECONNREFUSED 127.0.0.1:5432",
    "at file:///app/node_modules/@electric-sql/pglite/dist/index.js:1:2",
    "see https://jsr.io/@scope/name",
    'column "token" is of type text',
    "npm install sumak @electric-sql/pglite",
  ])("leaves %s", (text) => {
    expect(withoutSecrets(text)).toBe(text)
  })
})

it("reaches every line on stderr, and no data on stdout", () => {
  const io = recordingIo()
  const out = createOutput(io)
  const url = "postgres://app:hunter2@db/x"
  out.note(url)
  out.warning(url)
  out.error(url)
  expect(io.err).not.toContain("hunter2")
  expect(io.err.match(/\*\*\*@db/g)).toHaveLength(3)
  out.data(`SELECT '${url}'`)
  expect(io.out).toBe(`SELECT '${url}'`)
})
