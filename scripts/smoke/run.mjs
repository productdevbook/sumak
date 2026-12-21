import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const here = import.meta.dirname
const [cell, tarball] = process.argv.slice(2)
if (!cell || !tarball) {
  console.error("usage: node scripts/smoke/run.mjs <node|bun|deno|workerd|typescript@x> <tarball>")
  process.exit(1)
}
const packed = resolve(tarball)
const project = mkdtempSync(join(tmpdir(), "sumak-smoke-"))

function run(command, args) {
  console.log(`$ ${command} ${args.join(" ")}`)
  const { status, error } = spawnSync(command, args, { cwd: project, stdio: "inherit" })
  if (error) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}`)
}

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
  rmSync(project, { recursive: true, force: true })
}
