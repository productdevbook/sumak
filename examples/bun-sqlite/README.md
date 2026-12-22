# sumak + Bun + bun:sqlite

A todo API on `Bun.serve` and the SQLite client that Bun brings. No database server, and no package besides sumak.

## Run

```bash
bun install
bun run migrate     # creates app.db
bun run dev
```

```bash
curl -X POST http://localhost:3000/todos \
  -H 'content-type: application/json' \
  -d '{"title":"water the plants"}'
curl -X POST http://localhost:3000/todos/1/done
curl http://localhost:3000/todos
```

## Worth noting

- **The CLI runs in Bun.** `sumak.config.ts` loads `bun:sqlite`, which Node does not have, so the script is `bunx --bun sumak`.
- **`init` sets the connection up.** It runs once before the first statement, here to turn on the write-ahead log.
- **SQLite blocks.** `bun:sqlite` is synchronous: a slow query holds up every request, and `timeoutMs` on a statement is refused.
