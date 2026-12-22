import { spawn, spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "../..")
const [example, tarball] = process.argv.slice(2)
if (!example || !tarball) {
  console.error("usage: DATABASE_URL=... node scripts/examples/run.mjs <example> <tarball>")
  process.exit(1)
}
const source = join(root, "examples", example)
if (!existsSync(join(source, "package.json"))) {
  console.error(`there is no examples/${example}/package.json`)
  process.exit(1)
}

const base = "http://localhost:3000"
const json = (body) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

/** The requests each server must answer, in order; the last one is a GET answered with 200. */
const servers = {
  "bun-sqlite": [
    { path: "/todos", init: json({ title: "Write a test" }), status: 201 },
    { path: "/todos/1/done", init: json({}), status: 200 },
    { path: "/todos", status: 200, contains: '"done":true' },
  ],
  "cloudflare-d1": [
    { path: "/notes", init: json({ author: "ada", body: "hello" }), status: 201 },
    { path: "/notes", status: 200, contains: '"body":"hello"' },
  ],
  deno: [
    { path: "/entries", init: json({ name: "ada", message: "hello" }), status: 201 },
    { path: "/entries", status: 200, contains: '"message":"hello"' },
  ],
  express: [{ path: "/posts?limit=100", status: 200 }],
  fastify: [
    {
      path: "/products",
      init: json({ sku: "widget-42", name: "Widget", priceCents: 2500 }),
      status: 201,
    },
    { path: "/products/widget-42", status: 200, contains: '"priceCents":2500' },
  ],
  hono: [
    { path: "/products", init: json({ sku: "widget", stock: 2 }), status: 201 },
    { path: "/orders", init: json({ sku: "widget", quantity: 1 }), status: 201 },
    { path: "/orders", init: json({ sku: "widget", quantity: 5 }), status: 409 },
    { path: "/products", status: 200, contains: '"stock":1' },
  ],
  nextjs: [{ path: "/", status: 200, contains: "Tasks" }],
  nitro: [
    {
      path: "/api/events",
      init: json({ source: "checkout", payload: { orderId: 42 } }),
      status: 201,
    },
    { path: "/api/events?limit=10", status: 200, contains: '"source":"checkout"' },
  ],
  nuxt: [
    { path: "/api/tasks", init: json({ title: "Write a test" }), status: 201 },
    { path: "/api/tasks", status: 200, contains: '"title":"Write a test"' },
  ],
}

const project = mkdtempSync(join(tmpdir(), `sumak-example-${example}-`))
const env = {
  ...process.env,
  NITRO_DATABASE_URL: process.env.DATABASE_URL,
  NUXT_DATABASE_URL: process.env.DATABASE_URL,
  NEXT_TELEMETRY_DISABLED: "1",
  NUXT_TELEMETRY_DISABLED: "1",
}

/** The body with JSON on one line: a dev server may indent it. */
async function bodyOf(response) {
  const text = await response.text()
  const type = response.headers.get("content-type") ?? ""
  return /^application\/json\b/.test(type) ? JSON.stringify(JSON.parse(text)) : text
}

function run(command, ...args) {
  console.log(`$ ${command} ${args.join(" ")}`)
  const { status, error } = spawnSync(command, args, { cwd: project, env, stdio: "inherit" })
  if (error) throw error
  if (status !== 0) throw new Error(`${command} ${args.join(" ")} exited with ${status}`)
}

/** Waits until the server runs: it accepts connections and is past the 5xx of a first build. */
async function started(server, path) {
  const deadline = Date.now() + 180_000
  let last = "no answer"
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error(`the server exited with ${server.exitCode}`)
    try {
      const response = await fetch(base + path, { signal: AbortSignal.timeout(60_000) })
      const text = await response.text()
      if (response.status < 500) return
      last = `${response.status} ${text.slice(0, 2000)}`
    } catch (error) {
      last = String(error.cause ?? error)
    }
    await new Promise((done) => setTimeout(done, 1000))
  }
  throw new Error(`GET ${path} was never answered: ${last}`)
}

async function answers(requests) {
  const server = spawn("npm", ["run", "dev"], {
    cwd: project,
    env,
    stdio: "inherit",
    detached: true,
  })
  try {
    await started(server, requests.at(-1).path)
    for (const { path, init, status, contains = "" } of requests) {
      const response = await fetch(base + path, { ...init, signal: AbortSignal.timeout(60_000) })
      const text = await bodyOf(response)
      const line = `${init?.method ?? "GET"} ${path} answered ${response.status}`
      if (response.status !== status || !text.includes(contains))
        throw new Error(
          `${line}, expected ${status} with ${contains || "any body"}\n${text.slice(0, 2000)}`,
        )
      console.log(line)
    }
  } finally {
    try {
      process.kill(-server.pid, "SIGKILL")
    } catch (error) {
      console.log(`the server was already gone: ${error.message}`)
    }
  }
}

try {
  cpSync(source, project, {
    recursive: true,
    filter: (path) => !/[\\/](?:node_modules|\.next|\.nuxt|\.output)$/.test(path),
  })
  const manifest = JSON.parse(readFileSync(join(project, "package.json"), "utf8"))
  manifest.dependencies.sumak = `file:${resolve(tarball)}`
  writeFileSync(join(project, "package.json"), JSON.stringify(manifest, null, 2))
  run("npm", "install", "--no-audit", "--no-fund")
  run("npm", "run", "typecheck")
  if (example in servers) {
    run("npm", "run", "migrate")
    await answers(servers[example])
  } else if (example === "sqlite-script") {
    run("npm", "run", "migrate")
    run("npm", "start")
  } else if (example === "aws-lambda") {
    cpSync(join(import.meta.dirname, "invoke-lambda.mjs"), join(project, "invoke-lambda.mjs"))
    run("node", "invoke-lambda.mjs")
  }
} finally {
  rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
