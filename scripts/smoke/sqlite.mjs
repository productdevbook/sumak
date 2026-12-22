const { Database, DatabaseSync = Database } = await import(
  globalThis.Bun ? "bun:sqlite" : "node:sqlite"
)

/** The SQLite of the runtime in the shape of better-sqlite3, so that nothing is compiled. */
export function openSqlite(path) {
  const db = new DatabaseSync(path)
  return {
    exec: (sql) => void db.exec(sql),
    close: () => db.close(),
    prepare(sql) {
      const statement = db.prepare(sql)
      return {
        all: (...params) => statement.all(...params),
        run: (...params) => statement.run(...params),
        iterate: (...params) => statement.iterate(...params),
      }
    },
  }
}
