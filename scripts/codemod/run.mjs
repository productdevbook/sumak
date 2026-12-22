import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "../..")
const codemod = join(root, "packages", "codemod")
const [name, tarball] = process.argv.slice(2)
if (!name || !tarball) {
  console.error("usage: node scripts/codemod/run.mjs <shop or an example> <tarball>")
  process.exit(1)
}

/** The files a type check needs that the examples of 0.3 did not have. */
const HARNESS = ["tsconfig.json", "src/app/layout.tsx"]

const work = mkdtempSync(join(tmpdir(), `sumak-codemod-${name}-`))
const tool = join(work, "tool")
const project = join(work, "project")
const env = { ...process.env, NEXT_TELEMETRY_DISABLED: "1", NUXT_TELEMETRY_DISABLED: "1" }

function run(cwd, command, ...args) {
  console.log(`$ ${command} ${args.join(" ")}`)
  const { status, error } = spawnSync(command, args, { cwd, env, stdio: "inherit" })
  if (error) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}`)
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"))
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)

function installTool() {
  mkdirSync(tool)
  run(codemod, "npm", "pack", "--pack-destination", tool)
  const packed = readdirSync(tool).find((file) => file.endsWith(".tgz"))
  writeJson(join(tool, "package.json"), { name: "tool", private: true })
  run(tool, "npm", "install", "--no-audit", "--no-fund", `./${packed}`)
}

/** An example as it was at v0.3.0, with what its type check needs from the example of today. */
function checkOutExample() {
  const today = join(root, "examples", name)
  const archive = join(work, "example.tar")
  run(root, "git", "archive", "--output", archive, "v0.3.0", `examples/${name}`)
  run(project, "tar", "-xf", archive, "--strip-components=2")
  for (const file of HARNESS) {
    if (!existsSync(join(today, file)) || existsSync(join(project, file))) continue
    mkdirSync(dirname(join(project, file)), { recursive: true })
    cpSync(join(today, file), join(project, file))
  }
  const now = readJson(join(today, "package.json"))
  const path = join(project, "package.json")
  const then = existsSync(path) ? readJson(path) : now
  writeJson(path, {
    ...then,
    scripts: { ...then.scripts, typecheck: now.scripts.typecheck },
    dependencies: { ...then.dependencies, sumak: "0.3.0" },
    devDependencies: now.devDependencies,
  })
}

/** The text of every file of the project by its path. */
function snapshot() {
  const files = {}
  for (const entry of readdirSync(project, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (entry.isFile() && !/[\\/]node_modules[\\/]/.test(path))
      files[path] = readFileSync(path, "utf8")
  }
  return JSON.stringify(files)
}

const rewrite = (...flags) =>
  run(
    project,
    "node",
    join(tool, "node_modules/sumak-codemod/bin/sumak-codemod.mjs"),
    "1.0",
    ...flags,
  )

function changesNothing(...flags) {
  const before = snapshot()
  rewrite(...flags)
  if (snapshot() !== before) throw new Error(`sumak-codemod 1.0 ${flags.join(" ")} changed a file`)
}

try {
  installTool()
  mkdirSync(project)
  if (name === "shop") {
    cpSync(join(codemod, "fixtures", name), project, { recursive: true })
    run(project, "npm", "install", "--no-audit", "--no-fund")
    run(project, "npm", "run", "typecheck")
  } else checkOutExample()

  changesNothing("--dry-run")
  const before = snapshot()
  rewrite()
  if (name !== "aws-lambda" && name !== "casl-integration" && snapshot() === before)
    throw new Error("sumak-codemod 1.0 changed nothing")
  changesNothing()

  const patch = join(codemod, "fixtures", `${name}.patch`)
  if (existsSync(patch)) run(project, "git", "apply", "--verbose", patch)

  const manifest = readJson(join(project, "package.json"))
  manifest.dependencies.sumak = `file:${resolve(tarball)}`
  writeJson(join(project, "package.json"), manifest)
  run(project, "npm", "install", "--no-audit", "--no-fund")
  run(project, "npm", "run", "typecheck")
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
