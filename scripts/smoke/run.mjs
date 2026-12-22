import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const here = import.meta.dirname
const [cell, tarball] = process.argv.slice(2)
if (!cell || !tarball) {
  console.error(
    "usage: node scripts/smoke/run.mjs <node|bun|deno|workerd|typescript@x|cli-configs|cli-npm|cli-pnpm|cli-yarn|cli-bun|cli-deno> <tarball>",
  )
  process.exit(1)
}
const packed = resolve(tarball)
const project = mkdtempSync(join(tmpdir(), "sumak-smoke-"))

// npm and npx are .cmd files on Windows, which only a shell starts.
const shell = process.platform === "win32"

function run(command, args) {
  console.log(`$ ${command} ${args.join(" ")}`)
  const { status, error } = spawnSync(command, args, { cwd: project, stdio: "inherit", shell })
  if (error) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}`)
}

/** The exit code and the output of the CLI, started by `command`. */
function sumak([command, ...first], args, env = {}) {
  console.log(`$ ${[command, ...first, ...args].join(" ")}`)
  const result = spawnSync(command, [...first, ...args], {
    cwd: project,
    encoding: "utf8",
    shell,
    env: { ...process.env, ...env },
  })
  if (result.error) throw result.error
  console.log(result.stdout + result.stderr)
  return result
}

const BIN = "node_modules/sumak/bin/sumak.mjs"
const write = (name, text) => writeFileSync(join(project, name), text)
const copy = (name) => cpSync(join(here, name), join(project, name))
const npmInstall = (...packages) => run("npm", ["install", "--no-audit", "--no-fund", ...packages])

const cells = {
  node() {
    npmInstall(packed)
    copy("smoke.mjs")
    copy("smoke.cjs")
    run("node", ["smoke.mjs"])
    run("node", ["smoke.cjs"])
    run("npx", ["--no-install", "sumak", "--help"])
    configs()
  },
  bun() {
    run("bun", ["add", packed])
    copy("smoke.mjs")
    copy("smoke.cjs")
    run("bun", ["smoke.mjs"])
    run("bun", ["smoke.cjs"])
    run("bun", ["node_modules/sumak/bin/sumak.mjs", "--help"])
  },
  deno() {
    npmInstall(packed)
    copy("smoke.mjs")
    run("deno", ["run", "--node-modules-dir=manual", "--allow-read", "smoke.mjs"])
  },
  "cli-configs"() {
    npmInstall(packed)
    configs()
  },
  "cli-npm"() {
    npmInstall(packed)
    cli("npx", "--no-install", "sumak")
    initialized("node-sqlite", "npx", "--no-install", "sumak")
    missingClient("npx", "--no-install", "sumak")
  },
  "cli-pnpm"() {
    const pnpm = ["npx", "--yes", "pnpm@10"]
    run(pnpm[0], [...pnpm.slice(1), "add", packed])
    cli(...pnpm, "exec", "sumak")
  },
  "cli-yarn"() {
    const yarn = ["npx", "--yes", "--package=@yarnpkg/cli-dist@4", "yarn"]
    write(".yarnrc.yml", "nodeLinker: node-modules\nenableTelemetry: false\n")
    write("yarn.lock", "")
    run(yarn[0], [...yarn.slice(1), "add", `sumak@file:${packed}`])
    cli(...yarn, "run", "sumak")
  },
  "cli-bun"() {
    run("bun", ["add", packed])
    cli("bun", BIN)
    initialized("bun-sqlite", "bun", BIN)
  },
  "cli-deno"() {
    npmInstall(packed)
    cli("deno", "run", "--allow-all", "--node-modules-dir=manual", BIN)
  },
  async workerd() {
    const [{ build }, { Miniflare }] = await Promise.all([import("esbuild"), import("miniflare")])
    npmInstall(packed)
    copy("worker.mjs")
    const bundle = await build({
      entryPoints: [join(project, "worker.mjs")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      write: false,
    })
    const contents = bundle.outputFiles[0].text
    const miniflare = new Miniflare({
      workers: [
        {
          config: {
            name: "smoke",
            compatibilityDate: "2026-07-01",
            manifest: {
              mainModule: "worker.mjs",
              modules: { "worker.mjs": { type: "esm", contents } },
            },
          },
        },
      ],
    })
    try {
      const response = await miniflare.dispatchFetch("http://localhost/?id=7")
      assert.equal(response.status, 200)
      const answer = await response.json()
      assert.deepEqual(answer, {
        sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = ?)',
        params: [7],
      })
      console.log("workerd answered", answer)
    } finally {
      await miniflare.dispose()
    }
  },
}

const SCHEMA = `import { defineSchema, integer, text } from "sumak"

export const schema = defineSchema({
  tables: { users: { id: integer().primaryKey(), name: text().notNull() } },
})
`

/** `--version`, and `migrate plan` against an empty SQLite file, with a TypeScript config. */
function cli(...command) {
  copy("sqlite.mjs")
  write("schema.ts", SCHEMA)
  write(
    "sumak.config.ts",
    `import { sumak } from "sumak"
import { defineConfig } from "sumak/cli"
import { betterSqlite3Driver } from "sumak/drivers/better-sqlite3"
import { sqliteDialect } from "sumak/sqlite"

import { schema } from "./schema.ts"
import { openSqlite } from "./sqlite.mjs"

const path: string = "app.db"
export default defineConfig({
  db: () =>
    sumak({ dialect: sqliteDialect(), driver: betterSqlite3Driver(openSqlite(path)), schema }),
})
`,
  )
  const manifest = JSON.parse(
    readFileSync(join(project, "node_modules/sumak/package.json"), "utf8"),
  )
  const version = sumak(command, ["--version"])
  assert.equal(version.status, 0)
  assert.equal(version.stdout.trim(), manifest.version)
  const plan = sumak(command, ["migrate", "plan"])
  assert.equal(plan.status, 0)
  assert.match(plan.stdout, /CREATE TABLE "users"/)
}

/** The files of `sumak init` for a driver the runtime brings, pushed to a new SQLite file. */
function initialized(driver, ...command) {
  const init = ["init", "--dialect", "sqlite", "--driver", driver, "--force"]
  assert.equal(sumak(command, init).status, 0)
  assert.equal(sumak(command, ["migrate", "push"]).status, 0)
  const { status, stdout } = sumak(command, ["doctor"])
  assert.equal(status, 0)
  assert.ok(stdout.includes(`driver: ${driver} (single connection)`))
  assert.match(stdout, /^plan: no changes$/m)
}

function missingClient(...command) {
  const init = ["init", "--dialect", "pg", "--driver", "postgres", "--force"]
  assert.equal(sumak(command, init).status, 0)
  const { status, stderr } = sumak(command, ["doctor", "--offline"])
  assert.equal(status, 1)
  const manifest = JSON.parse(
    readFileSync(join(project, "node_modules/sumak/package.json"), "utf8"),
  )
  assert.ok(stderr.includes(`npm install "postgres@${manifest.peerDependencies.postgres}"`))
}

/** Every kind of config file on this Node, and what the CLI says about one Node cannot read. */
function configs() {
  const [major, minor] = process.versions.node.split(".").map(Number)
  const strips = major > 22 || (major === 22 && minor >= 18)
  const option = strips ? {} : { NODE_OPTIONS: "--experimental-strip-types" }
  const load = (extension, from, more = "", env = {}) => {
    const name = `sumak.config.${extension}`
    write(
      name,
      `import { sumak } from "sumak"
import { sqliteDialect } from "sumak/sqlite"
import { schema } from "${from}"
${more}
export default { db: sumak({ dialect: sqliteDialect(), schema }) }
`,
    )
    const result = sumak([process.execPath, BIN], ["doctor", "--offline"], env)
    rmSync(join(project, name))
    return result
  }
  for (const extension of ["ts", "mts", "js", "mjs"]) {
    const typed = extension.endsWith("ts")
    write(`schema.${extension}`, SCHEMA)
    const more = typed ? "export const count: number = 1" : ""
    const from = `./schema.${extension}`
    if (typed && !strips) {
      const { status, stderr } = load(extension, from, more)
      assert.equal(status, 1)
      for (const part of ["Node 22.18", "NODE_OPTIONS=--experimental-strip-types", ".mjs"]) {
        assert.ok(stderr.includes(part), `the error does not name ${part}`)
      }
    }
    const { status, stdout } = load(extension, from, more, typed ? option : {})
    assert.equal(status, 0)
    assert.match(stdout, /^tables: 1$/m)
  }
  const failure = (...args) => {
    const { status, stderr } = load("ts", ...args, option)
    assert.equal(status, 1)
    return stderr
  }
  assert.match(failure("./schema.ts", "enum Mood { Sad }"), /remove enum, namespace/)
  assert.match(failure("./schema", ""), /relative imports need the file extension/)
}

function typescript(version) {
  npmInstall(packed, `typescript@${version}`)
  copy("types.ts")
  run("npx", ["--no-install", "tsc", "--version"])
  for (const [module, moduleResolution] of [
    ["node16", "node16"],
    ["nodenext", "nodenext"],
    ["esnext", "bundler"],
  ]) {
    const compilerOptions = {
      target: "es2022",
      lib: ["esnext", "dom"],
      module,
      moduleResolution,
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: [],
    }
    writeFileSync(
      join(project, "tsconfig.json"),
      JSON.stringify({ compilerOptions, files: ["types.ts"] }),
    )
    console.log(`moduleResolution ${moduleResolution}`)
    run("npx", ["--no-install", "tsc", "-p", "."])
  }
}

writeFileSync(
  join(project, "package.json"),
  JSON.stringify({ name: "sumak-smoke", private: true, type: "module" }),
)
try {
  if (cell.startsWith("typescript@")) typescript(cell.slice("typescript@".length))
  else if (cell in cells) await cells[cell]()
  else throw new Error(`there is no cell "${cell}"`)
} finally {
  rmSync(project, { recursive: true, force: true, maxRetries: 5 })
}
