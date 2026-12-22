# sumak + Cloudflare Workers + D1

A Worker with two routes on a D1 database: list notes, and add one.

## Run

```bash
bun install
bun run migrate     # writes migrations/ and applies it to the local D1
bun run dev
```

```bash
curl -X POST http://localhost:3000/notes \
  -H 'content-type: application/json' \
  -d '{"author":"ada","body":"hello"}'
curl http://localhost:3000/notes
```

## Worth noting

- **`db.batch()` instead of a transaction.** D1 keeps no transaction open between calls, so `db.transaction()` throws. The statements of a batch take effect together or not at all.
- **An instance for each request.** The binding is in `env`, so `sumak()` is called in `fetch`. It opens no connection.
- **Migrations are files.** `sumak migrate generate` compares the schema with its last snapshot and writes SQL; it needs no database. Wrangler applies the files. Commit the `migrations` directory.
- **100 parameters.** D1 binds at most 100 in one statement. `db.insertMany()` splits its rows by that.

## After a change of the schema

```bash
bun run generate --name add_tags
bunx wrangler d1 migrations apply sumak-example --local
```

## Deploy

Create the database with `bunx wrangler d1 create sumak-example` and put its id in `wrangler.jsonc`. Then:

```bash
bun run migrate:remote
bun run deploy
```
