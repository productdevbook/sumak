import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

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

const manifest = JSON.parse(readFileSync(join(here, "../../package.json"), "utf8"))
const PGLITE = `@electric-sql/pglite@${manifest.devDependencies["@electric-sql/pglite"]}`

/** Puts the example with a .sql import into the project. */
const copySqlExample = () => cpSync(join(here, "sql"), project, { recursive: true })

function versionOf(command, flag = "--version") {
  const { stdout } = spawnSync(command, [flag], { encoding: "utf8" })
  return /(\d+)\.(\d+)/.exec(stdout).slice(1).map(Number)
}
const atLeast = ([major, minor], [wantedMajor, wantedMinor]) =>
  major > wantedMajor || (major === wantedMajor && minor >= wantedMinor)

/** The JSON a Worker answers one request with. */
async function askWorker(contents) {
  const { Miniflare } = await import("miniflare")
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
    console.log("workerd answered", answer)
    return answer
  } finally {
    await miniflare.dispose()
  }
}

const cells = {
  node() {
    npmInstall(packed)
    copy("smoke.mjs")
    copy("smoke.cjs")
    run("node", ["smoke.mjs"])
    run("node", ["smoke.cjs"])
    run("npx", ["--no-install", "sumak", "--help"])
    configs()
    if (!atLeast(versionOf("node"), [22, 15])) return
    npmInstall(PGLITE)
    copySqlExample()
    run("node", ["--import", "sumak/sql/register", "main.mjs"])
  },
  bun() {
    run("bun", ["add", packed])
    copy("smoke.mjs")
    copy("smoke.cjs")
    run("bun", ["smoke.mjs"])
    run("bun", ["smoke.cjs"])
    run("bun", ["node_modules/sumak/bin/sumak.mjs", "--help"])
    run("bun", ["add", PGLITE])
    copySqlExample()
    run("bun", ["--preload", "sumak/sql/register", "main.mjs"])
    run("bun", ["bun-build.mjs"])
    run("bun", ["bundle/main.js"])
  },
  deno() {
    npmInstall(packed)
    copy("smoke.mjs")
    run("deno", ["run", "--node-modules-dir=manual", "--allow-read", "smoke.mjs"])
    // Deno 2.0 has no module.registerHooks.
    if (!atLeast(versionOf("deno"), [2, 1])) return
    npmInstall(PGLITE)
    copySqlExample()
    run("deno", [
      "run",
      "--node-modules-dir=manual",
      "--allow-all",
      "--preload",
      "./preload.mjs",
      "main.mjs",
    ])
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
    const [{ build }, vite] = await Promise.all([import("esbuild"), import("vite")])
    const bundle = async (entry) => {
      const { outputFiles } = await build({
        entryPoints: [join(project, entry)],
        bundle: true,
        format: "esm",
        platform: "neutral",
        write: false,
      })
      return outputFiles[0].text
    }
    npmInstall(packed, PGLITE)
    copy("worker.mjs")
    assert.deepEqual(await askWorker(await bundle("worker.mjs")), {
      sql: 'SELECT "id", "name" FROM "users" WHERE ("id" = ?)',
      params: [7],
    })

    copySqlExample()
    const { expected } = await import(pathToFileURL(join(project, "expected.mjs")).href)
    const { viteSqlFiles } = await import(
      pathToFileURL(join(project, "node_modules/sumak/dist/sql/plugin.mjs")).href
    )
    const [{ output }] = [
      await vite.build({
        root: project,
        configFile: false,
        build: {
          write: false,
          target: "esnext",
          lib: { entry: "worker.mjs", formats: ["es"], fileName: "worker" },
        },
        plugins: [viteSqlFiles({ tsconfig: join(project, "tsconfig.json") })],
      }),
    ].flat()
    assert.deepEqual(await askWorker(output[0].code), expected)

    run("npx", ["--no-install", "sumak", "sql", "build"])
    for (const name of ["schema.mjs", "worker.mjs"]) {
      cpSync(join(project, name), join(project, "dist", name))
    }
    const caller = readFileSync(join(project, "answer.mjs"), "utf8")
    writeFileSync(join(project, "dist/answer.mjs"), caller.replace("users.sql", "users.sql.js"))
    assert.deepEqual(await askWorker(await bundle("dist/worker.mjs")), expected)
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
  sqlTypes()
}

/** Types the SQL example by the .d.sql.ts files `sumak sql types` writes. */
function sqlTypes() {
  npmInstall(PGLITE)
  copySqlExample()
  // The declaration imports the schema, so here it is a module with types.
  cpSync(join(project, "schema.mjs"), join(project, "schema.ts"))
  const config = readFileSync(join(project, "tsconfig.json"), "utf8")
  writeFileSync(join(project, "tsconfig.sql.json"), config.replace("schema.mjs", "schema.ts"))
  run("npx", ["--no-install", "sumak", "sql", "types", "--tsconfig", "tsconfig.sql.json"])
  run("npx", [
    "--no-install",
    "sumak",
    "sql",
    "types",
    "--check",
    "--tsconfig",
    "tsconfig.sql.json",
  ])
  const compilerOptions = {
    target: "es2022",
    lib: ["esnext", "dom"],
    module: "esnext",
    moduleResolution: "bundler",
    allowArbitraryExtensions: true,
    strict: true,
    noEmit: true,
    types: [],
  }
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({ compilerOptions, files: ["types.ts"] }),
  )
  run("npx", ["--no-install", "tsc", "-p", "."])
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
