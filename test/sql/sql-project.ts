import { execFileSync, spawn, spawnSync } from "node:child_process"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

import { frame, MessageReader } from "../../src/sql/framing.ts"

const TSC = resolve("node_modules/typescript/bin/tsc")
export const MAPPER = resolve("dist/sql/mapper.mjs")

export function ensureDist(): void {
  if (!existsSync(MAPPER)) execFileSync(resolve("node_modules/.bin/tsdown"), [])
}

const TSCONFIG = (options: unknown) => ({
  compilerOptions: {
    target: "esnext",
    module: "esnext",
    moduleResolution: "bundler",
    strict: true,
    skipLibCheck: true,
    verbatimModuleSyntax: true,
    noEmit: true,
    types: [],
  },
  contentMappers: [{ package: "sumak", extensions: [".sql"], options }],
  include: ["src"],
})

/** The parts of a project that every test needs. */
export const BASE: Readonly<Record<string, string>> = {
  "src/people.ts": `import { boolean, integer, namedEnum, serial, text } from "sumak"

export const mood = namedEnum("mood", ["calm", "loud"])

export const tables = {
  users: {
    id: serial().primaryKey(),
    name: text().notNull(),
    active: boolean().notNull(),
    mood: mood.column(),
  },
  orders: {
    id: serial().primaryKey(),
    userId: integer().notNull().name("user_id"),
    total: integer().notNull(),
    year: integer().notNull(),
  },
}
`,
  "src/schema.ts": `import { defineSchema } from "sumak"

import { mood, tables } from "./people.js"

console.log("a schema may print")
export const schema = defineSchema({ enums: [mood], tables })
`,
  "src/db.ts": `import { sumak } from "sumak"
import { pgDialect } from "sumak/pg"

import { schema } from "./schema.js"

export const db = sumak({ dialect: pgDialect(), schema })
`,
  "src/top-spenders.sql": `-- The people who spent the most.
SELECT u.id, u.name, u.mood, sum(o.total) AS spent
FROM users u
JOIN orders o ON o.user_id = u.id
WHERE u.active = :active AND (o.year > :since OR o.id > :since)
GROUP BY u.id, u.name, u.mood
ORDER BY spent DESC
`,
  "src/report.ts": `import { db } from "./db.js"
import spenders from "./top-spenders.sql"

export const query = spenders(db, { active: true, since: 10 })
export const rows: Promise<
  { id: number; name: string; mood: "calm" | "loud" | null; spent: bigint | null }[]
> = query.many()
export const top = query.first().then((row) => row?.spent)
export const names = query.many().then((all) => all.map((row) => row.name))
`,
}

export class SqlProjectFixture {
  readonly root: string

  constructor(
    files: Readonly<Record<string, string>> = {},
    options: unknown = { schema: "./src/schema.ts" },
  ) {
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "sumak-sql-")))
    this.write("package.json", JSON.stringify({ name: "fixture", private: true, type: "module" }))
    this.write("tsconfig.json", JSON.stringify(TSCONFIG(options), null, 2))
    for (const [path, text] of Object.entries({ ...BASE, ...files })) this.write(path, text)
    mkdirSync(join(this.root, "node_modules/@electric-sql"), { recursive: true })
    symlinkSync(resolve("."), join(this.root, "node_modules/sumak"))
    symlinkSync(
      realpathSync("node_modules/@electric-sql/pglite"),
      join(this.root, "node_modules/@electric-sql/pglite"),
    )
  }

  write(path: string, text: string): void {
    mkdirSync(dirname(join(this.root, path)), { recursive: true })
    writeFileSync(join(this.root, path), text)
  }

  read(path: string): string {
    return readFileSync(join(this.root, path), "utf8")
  }

  /** The path of each file from the root, with `/` on every system. */
  files(): string[] {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.name === "node_modules") return []
        const path = join(dir, entry.name)
        return entry.isDirectory() ? walk(path) : [relative(this.root, path).replaceAll("\\", "/")]
      })
    return walk(this.root).sort()
  }

  tsc(...args: string[]): { readonly status: number | null; readonly output: string } {
    const { status, stdout, stderr } = spawnSync("node", [TSC, "-p", ".", ...args], {
      cwd: this.root,
      encoding: "utf8",
    })
    return { status, output: stdout + stderr }
  }

  spawn(...args: string[]): ChildProcessWithoutNullStreams {
    return spawn("node", [TSC, ...args], { cwd: this.root })
  }

  /** Makes an installed package one of the project's own. */
  link(name: string): void {
    const path = join(this.root, "node_modules", name)
    mkdirSync(dirname(path), { recursive: true })
    symlinkSync(realpathSync(join("node_modules", name)), path)
  }

  run(
    command: string,
    args: readonly string[],
    env: Readonly<Record<string, string>> = {},
  ): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
    const { status, stdout, stderr } = spawnSync(command, args, {
      cwd: this.root,
      encoding: "utf8",
      env: { ...process.env, ...env },
    })
    return { status, stdout, stderr }
  }

  /** The `sumak` command. */
  sumak(...args: string[]) {
    return this.run("node", [resolve("bin/sumak.mjs"), ...args])
  }

  /** Deletes one file, or the whole project. */
  remove(path = ""): void {
    rmSync(join(this.root, path), { recursive: true, force: true })
  }
}

/** Runs `probe` until it returns a value. */
export async function eventually<T>(
  probe: () => T | undefined | Promise<T | undefined>,
  what: () => string,
): Promise<T> {
  for (const end = Date.now() + 45_000; Date.now() < end;) {
    const value = await probe()
    if (value !== undefined) return value
    await new Promise((done) => setTimeout(done, 200))
  }
  throw new Error(`nothing came: ${what()}`)
}

interface Message {
  readonly id?: number
  readonly method?: string
  readonly params?: { readonly items?: readonly unknown[] }
  readonly result?: unknown
  readonly error?: { readonly message: string }
}

/** One side of a JSON-RPC conversation over the standard streams of a process. */
export class RpcClient {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #waiting = new Map<number, (message: Message) => void>()
  #last = 0

  constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child
    const reader = new MessageReader()
    child.stdout.on("data", (chunk: Uint8Array) => {
      for (const message of reader.push(chunk) as Message[]) this.#receive(message)
    })
  }

  #receive(message: Message): void {
    if (message.method === undefined) {
      this.#waiting.get(message.id!)?.(message)
      this.#waiting.delete(message.id!)
    } else if (message.id !== undefined) {
      const items = message.params?.items ?? []
      const result = message.method === "workspace/configuration" ? items.map(() => null) : null
      this.send({ id: message.id, result })
    }
  }

  send(message: object): void {
    this.#child.stdin.write(frame({ jsonrpc: "2.0", ...message }))
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params })
  }

  answer(method: string, params: unknown): Promise<Message> {
    const id = ++this.#last
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`no answer to ${method}`)), 45_000)
      this.#waiting.set(id, (message) => {
        clearTimeout(timer)
        done(message)
      })
      this.send({ id, method, params })
    })
  }

  async request(method: string, params: unknown): Promise<any> {
    const { result, error } = await this.answer(method, params)
    if (error !== undefined) throw new Error(`${method}: ${error.message}`)
    return result
  }

  close(): void {
    this.#child.kill()
  }
}

interface Place {
  readonly line: number
  readonly character: number
}

/** `tsc --lsp` on a fixture, with its files open. */
export class LanguageServer {
  readonly rpc: RpcClient
  readonly #project: SqlProjectFixture

  constructor(project: SqlProjectFixture) {
    this.#project = project
    this.rpc = new RpcClient(project.spawn("--lsp", "--stdio"))
  }

  async open(...files: string[]): Promise<void> {
    await this.rpc.request("initialize", {
      processId: null,
      rootUri: this.uri(""),
      capabilities: {
        workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
        textDocument: { diagnostic: {} },
      },
      initializationOptions: { runExternalCode: true },
    })
    this.rpc.notify("initialized", {})
    for (const file of files) {
      this.rpc.notify("textDocument/didOpen", {
        textDocument: {
          uri: this.uri(file),
          languageId: file.endsWith(".sql") ? "sql" : "typescript",
          version: 1,
          text: this.#project.read(file),
        },
      })
    }
  }

  uri(file: string): string {
    return pathToFileURL(join(this.#project.root, file)).href
  }

  /** The place of the first letter of `needle`, `skip` letters into it. */
  at(file: string, needle: string, skip = 0): { textDocument: { uri: string }; position: Place } {
    const text = this.#project.read(file)
    const found = text.indexOf(needle)
    if (found === -1) throw new Error(`${file} has no ${needle}`)
    const before = text.slice(0, found + skip).split("\n")
    return {
      textDocument: { uri: this.uri(file) },
      position: { line: before.length - 1, character: before.at(-1)!.length },
    }
  }

  /** Each place as `file:line text`, sorted; the text is what the range covers. */
  #places(found: readonly { uri: string; range: { start: Place; end: Place } }[]): string[] {
    return [
      ...new Set(
        found.map(({ uri, range: { start, end } }) => {
          const file = uri.slice(this.uri("").length).replace(/^\//, "")
          const line = this.#project.read(file).split("\n")[start.line]!
          return `${file}:${start.line + 1} ${line.slice(start.character, end.character)}`
        }),
      ),
    ].sort()
  }

  async definition(file: string, needle: string, skip = 0): Promise<string[]> {
    const result = await this.rpc.request("textDocument/definition", this.at(file, needle, skip))
    const list = (result === null ? [] : Array.isArray(result) ? result : [result]) as any[]
    return this.#places(
      list.map((link) => ({
        uri: link.uri ?? link.targetUri,
        range: link.range ?? link.targetSelectionRange,
      })),
    )
  }

  /** What an editor shows over the first letter of `needle`. */
  async hover(file: string, needle: string): Promise<string> {
    const result = await this.rpc.request("textDocument/hover", this.at(file, needle))
    const contents = result?.contents ?? ""
    return typeof contents === "string" ? contents : contents.value
  }

  async references(file: string, needle: string, skip = 0): Promise<string[]> {
    const result = await this.rpc.request("textDocument/references", {
      ...this.at(file, needle, skip),
      context: { includeDeclaration: true },
    })
    return this.#places(result ?? [])
  }

  /** The places a rename writes to; none when the server refuses it. */
  async rename(file: string, needle: string, skip = 0): Promise<string[]> {
    const { result } = await this.rpc.answer("textDocument/rename", {
      ...this.at(file, needle, skip),
      newName: "renamed",
    })
    const edit = (result ?? {}) as {
      changes?: Record<string, { range: any }[]>
      documentChanges?: { textDocument: { uri: string }; edits: { range: any }[] }[]
    }
    const changes = [
      ...Object.entries(edit.changes ?? {}),
      ...(edit.documentChanges ?? []).map((c) => [c.textDocument.uri, c.edits] as const),
    ]
    return this.#places(
      changes.flatMap(([uri, edits]) => edits.map(({ range }) => ({ uri, range }))),
    )
  }

  async diagnostics(file: string): Promise<{ message: string; start: Place }[]> {
    const report = await this.rpc.request("textDocument/diagnostic", {
      textDocument: { uri: this.uri(file) },
    })
    return ((report?.items ?? []) as { message: string; range: { start: Place } }[]).map(
      ({ message, range }) => ({ message, start: range.start }),
    )
  }
}
