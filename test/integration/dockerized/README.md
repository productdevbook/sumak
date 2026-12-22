# Dockerized integration tests

End-to-end tests against **real** MySQL and MSSQL servers running in docker. The default `bun run test` run skips them — spinning up containers on every save loop is too slow and too flaky. These exist for:

1. CI workflows that can afford a ~45-second setup.
2. Local verification before a release.
3. Reproducing a bug someone reported against a live database.

## Running

```bash
# 1. Start the servers. MSSQL takes ~30s to boot on first pull; wait
#    until both services show `(healthy)` in docker ps.
docker compose -f test/integration/dockerized/docker-compose.yml up -d

# 2. Install the driver deps. They're NOT in the main devDependencies —
#    they're optional, and the default test suite must work without
#    them (zero-dep stance).
bun add -d mysql2 mssql

# 3. Run the suite.
INTEGRATION_DB=1 bunx vitest run test/integration/dockerized/

# 4. Tear down when done.
docker compose -f test/integration/dockerized/docker-compose.yml down -v
```

## Why not testcontainers-node?

testcontainers is a fine library but it brings 30+ transitive deps and a significant startup cost. For a zero-dep query builder, pulling it in — even as a devDependency — feels out of proportion. `docker compose up -d` is ~15 lines of YAML; the tests pick up on fixed `127.0.0.1` ports and skip themselves when not enabled. That's all the orchestration we need.

## Port choices

- **3307** for MySQL (not the default 3306) so a local dev MySQL doesn't clash.
- **1434** for MSSQL (not the default 1433) for the same reason.

Both bind to `127.0.0.1` explicitly, not `0.0.0.0`, so shared dev machines don't accidentally expose the test databases.

## CI

The `live-servers`, `live-postgres` and `live-mariadb` jobs in `.github/workflows/ci.yml` start one server of each supported version as a service container. Each cell sets `LIVE_<ENGINE>_VERSION`: `test/integration/server-version.test.ts` checks the server against it first, and the suites build their dialect from it through `test/helpers/live-server.ts`. Without the variable a suite uses the minimum version. `live-postgis` runs `postgis.test.ts` on one PostgreSQL with PostGIS, an extension the image of the other jobs does not have. The passwords are the throwaway values from `docker-compose.yml`.

## What's covered

`cli-live-mysql.test.ts` and `cli-live-mssql.test.ts` drive `sumak migrate push` and `sumak migrate plan` against a database that already has tables (shared scenarios in `live-cli.ts`). They create their own database `sumak_live_cli`. `LIVE_MYSQL_PORT` and `LIVE_MSSQL_PORT` override the ports.

`migration-files-live.test.ts` runs `createMigrator()` on the servers named in `LIVE_MIGRATION_FILES=mysql:3307,mssql:1434,pg:5433` (MariaDB: `mariadb:3308`), in a database `sumak_files` of its own.

`migration-ops-live.test.ts` runs `sumak migrate check --against live`, `verify`, `baseline` and `squash` on the servers named in `LIVE_MIGRATION_OPS=mysql:3307,mssql:1434,pg:5433` (MariaDB: `mariadb:3308`), in databases `sumak_ops` and `sumak_ops_shadow` of its own.

`migration-lock-live.test.ts` runs two migrations at once and checks that their steps never mix, and that a held migration lock and a held table lock end in their own timeout. `LIVE_LOCKS=mysql:3307,mssql:1434,pg:5433` names the engines and their ports; without it the file is skipped. It creates its own database `sumak_locks`.

`types-roundtrip.test.ts` creates a table with every column factory, inserts, reads back and plans to no changes.

`emulation-distinct-on.test.ts` (MySQL, MariaDB) and `emulation-apply.test.ts` (SQL Server) run each query of `../select-emulation-cases.ts` on the server and on PGlite and compare the rows. `emulation-lock.test.ts` holds row locks from two sessions on SQL Server.

The roundtrip suites give each dialect a small test: apply a two-table schema (users + posts with a FK and a UNIQUE), introspect it back, run a SELECT that forces a real plan, then drop. The goal isn't comprehensive coverage — that's what the mocked catalog tests in `test/introspect/` do — but to catch cases where the mock was too forgiving.

If you add a new feature that interacts with dialect-specific catalog quirks (index definitions, CHECK-constraint wrapping, computed columns), consider adding an integration case here alongside the mock test.
