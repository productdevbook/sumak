# sumak examples

Minimal integration recipes for sumak 0.9 — not tutorials. Each example is a single directory you can copy into a new project and adapt. They're small on purpose: the point is to show how sumak plugs into a given runtime, not to ship a production app.

All examples target **Node 24+**, except `bun-sqlite` (Bun 1.3+), `deno` (Deno 2+) and `cloudflare-d1` (workerd, with Node for the tools).

| directory                                 | stack                          | what it demonstrates                                                        |
| ----------------------------------------- | ------------------------------ | --------------------------------------------------------------------------- |
| [`express/`](./express)                   | Express 5 + pg                 | Request-scoped sumak, transactions, streaming response                      |
| [`fastify/`](./fastify)                   | Fastify 5 + pg                 | Plugin registration, schema validation + sumak types                        |
| [`hono/`](./hono)                         | Hono 5 + postgres.js           | An order in one transaction, a query cancelled with its request             |
| [`aws-lambda/`](./aws-lambda)             | AWS Lambda + RDS Data API / pg | Cold-start-safe client reuse, AbortSignal on timeout                        |
| [`cloudflare-d1/`](./cloudflare-d1)       | Cloudflare Workers + D1        | `db.batch()` in place of a transaction, migration files applied by Wrangler |
| [`bun-sqlite/`](./bun-sqlite)             | Bun + bun:sqlite               | `Bun.serve` with no database server, the CLI on Bun                         |
| [`deno/`](./deno)                         | Deno + postgres.js             | `Deno.serve`, permissions, the CLI on Deno                                  |
| [`sqlite-script/`](./sqlite-script)       | Node + node:sqlite             | A script that imports a CSV file and prints a report                        |
| [`nextjs/`](./nextjs)                     | Next.js 16 App Router + pg     | Server Actions, streaming, per-request tenant scoping                       |
| [`nuxt/`](./nuxt)                         | Nuxt 4 + Nitro + pg            | File-system routes, multi-tenant plugin, HMR-safe Pool via Nitro close hook |
| [`nitro/`](./nitro)                       | Nitro 3 standalone + pg        | No Nuxt layer — deploy to Node / Cloudflare / Lambda from the same source   |
| [`casl-integration/`](./casl-integration) | CASL 6 + any driver            | `caslAuthz` + `subjectType` plugins, ability-derived `WHERE` injection      |

## Running locally

`cloudflare-d1`, `bun-sqlite` and `sqlite-script` need no database server. The others expect a Postgres connection via `DATABASE_URL`. The quickest way:

```bash
docker run --rm -e POSTGRES_PASSWORD=pg -p 5432:5432 postgres:17
export DATABASE_URL="postgres://postgres:pg@localhost:5432/postgres"
```

Then inside the example directory:

```bash
bun install
bun run migrate
bun run dev
```

`deno` uses `deno install` and `deno task`, and `sqlite-script` has `bun run start` instead of `dev`.

Each example's README explains the minimal schema it needs and includes a `bun run migrate` shortcut that uses the sumak CLI to create tables from the shared schema module.

## Why not Prisma-style code generation?

None of these examples require a build step. `import { schema } from "./schema"` (a `defineSchema` value) gives you the typed query builder directly; no `prisma generate`, no `drizzle-kit` before first run. If you want generated files (e.g. for introspection round-trips), `sumak introspect --out src/schema.generated.ts --force` handles that (`--force` overwrites the file of the last run) — but it's opt-in.
