# sumak in a SQLite script

A script that imports a CSV file into SQLite and prints a report. It uses `node:sqlite`, so there is no database server and no package besides sumak.

## Run

```bash
bun install
bun run migrate     # creates app.db
bun run start
```

## Worth noting

- **No build step.** Node runs the TypeScript files as they are.
- **`insertMany()` splits the rows.** One INSERT binds a limited number of values; a longer CSV becomes several statements.
- **A write to every row says so.** `deleteFrom()` without `.where()` needs `.allRows()`.
- **`db.close()` closes the file.** It is the last line of the script.
