# sumak + Deno

A guestbook on `Deno.serve`, PostgreSQL and postgres.js.

## Run

```bash
export DATABASE_URL="postgres://postgres:pg@localhost:5432/postgres"
deno install
deno task migrate     # creates the table via `sumak migrate push`
deno task dev
```

```bash
curl -X POST http://localhost:3000/entries \
  -H 'content-type: application/json' \
  -d '{"name":"ada","message":"hello"}'
curl http://localhost:3000/entries
```

## Worth noting

- **`package.json` holds the packages.** Deno reads it, and `deno task` runs its scripts. `deno.json` only says that packages are in `node_modules`.
- **Permissions.** The server needs `--allow-net` for the database and its port, `--allow-env` for `DATABASE_URL`, `--allow-read` for its files and `--allow-sys` for the user name postgres.js falls back to.
- **The CLI runs in Deno.** `sumak.config.ts` uses `Deno.env`, so `migrate` starts the CLI with `deno run`.
