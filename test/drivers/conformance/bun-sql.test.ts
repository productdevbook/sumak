import { describe, expect, it } from "bun:test"

import { bunSqlDriver } from "../../../src/drivers/bun-sql.ts"
import { InvalidConfigError } from "../../../src/errors.ts"
import { mysqlDialect } from "../../../src/mysql.ts"
import { pgDialect } from "../../../src/pg.ts"
import { driverContract } from "../../../src/testing.ts"
import { bunSqlRuns, openBunSql } from "../../integration/dockerized/bun-sql-client.ts"
import type { BunSqlEngine } from "../../integration/dockerized/bun-sql-client.ts"
import { enabled, enginesOf } from "../../integration/dockerized/engines.ts"

const dialects = {
  pg: () => pgDialect(),
  mysql: () => mysqlDialect(),
  mariadb: () => mysqlDialect({ flavor: "mariadb" }),
}

for (const engine of enginesOf("pg", "mysql", "mariadb") as BunSqlEngine[]) {
  const pg = engine === "pg"
  const cases = driverContract({
    dialect: dialects[engine](),
    capabilities: {
      dialect: pg ? "pg" : "mysql",
      transactions: "interactive",
      savepoints: true,
      isolation: ["READ UNCOMMITTED", "READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"],
      stream: false,
      cancel: pg ? "server" : "local",
      namedStatements: false,
      settings: true,
      copy: pg,
      ...(pg ? { listen: true } : {}),
    },
    connections: 2,
    async make() {
      const sql = await openBunSql(engine, "sumak_live_conf_bun_sql")
      return { driver: bunSqlDriver(sql), dispose: () => sql.close() }
    },
  })
  describe(`bunSqlDriver on ${engine}`, () => {
    for (const { name, run } of cases) it.skipIf(!enabled || !bunSqlRuns)(name, run)
  })
}

it.skipIf(bunSqlRuns)(`bunSqlDriver refuses Bun ${Bun.version}`, () => {
  const make = () => bunSqlDriver(new Bun.SQL("postgres://localhost/none"))
  expect(make).toThrow(InvalidConfigError)
  expect(make).toThrow(Bun.version)
})
