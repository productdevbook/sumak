export const HELP = `sumak — type-safe SQL query builder & migration tool

Usage:
  sumak <command> [options]

Commands:
  init                  write sumak.config.ts and src/schema.ts
  migrate generate      write a migration file from the schema; opens no database
  migrate up            apply the pending migration files
  migrate status        list the files as applied, pending, failed, modified or missing
  migrate check         check the files, the snapshots and the schema without a database
  migrate verify        run the pending files in a transaction and roll it back
  migrate hash          rewrite sumak.sum after a file was edited or added by hand
  migrate baseline      take over a database that has its tables already
  migrate squash        put one baseline in the place of the older files
  migrate push          change the live database to the schema, without files
  migrate plan          print what migrate push would run
  introspect            read the live database, emit a sumak schema file
  sql check             check every SQL file of a tsconfig
  sql types             write a .d.sql.ts beside each SQL file, for TypeScript 5.9 to 7.0
  sql build             write the module of each SQL file into outDir
  doctor                print the state of the config, the database and the migration files
  help                  print this help

Options of every command:
  --config <path>       path to the config; default SUMAK_CONFIG, else the only
                        sumak.config.ts, .mts, .js or .mjs of the working directory
  --env <name>          use the keys of environments.<name> in the config
  --verbose             print the stack and the causes of an error
  --help, -h            print this help
  --version             print the version of sumak

init:
  --dialect <name>      pg, mysql, sqlite or mssql
  --driver <name>       pg: pg, postgres, neon-http, aws-data-api, pglite, bun-sql;
                        mysql: mysql2, bun-sql;
                        sqlite: better-sqlite3, node-sqlite, bun-sqlite, libsql, d1;
                        mssql: mssql
  --force               overwrite the two files when they exist
migrate generate:
  --name <name>         name of the file: a-z, 0-9 and _
  --allow-destructive   write statements that drop or narrow too
  --fail-on warning     exit 1 and write nothing when the migration has a warning
  --rename <t.a=b>      the column a of table t is b in the schema; may repeat
  --rename-table <a=b>  the table a is b in the schema; may repeat
  --no-rename <t.a>     the column a of table t is dropped, not renamed; may repeat
migrate up:
  --yes                 apply statements that lose data without a question
  --allow-unordered     apply a file older than an applied one
  --no-lock             skip the migration lock
migrate check:
  --against live        compare the live database with the newest snapshot
migrate verify:
  --shadow              apply every file to the empty database migrate.shadow
migrate squash:
  --through <id>        the last file the baseline replaces
  --drop-manual         leave out what was written by hand
migrate push:
  --allow-destructive   drop live objects the schema does not have
  --yes                 apply statements that lose data without a question
  --recreate-views      drop and create again each existing view that cannot be compared
                        (views on MySQL and MariaDB, materialized views on PostgreSQL)
  --rename, --rename-table, --no-rename
                        as in migrate generate
  --no-transaction      no BEGIN/COMMIT around the statements (on sqlite only with --no-lock)
  --no-lock             skip the migration lock
migrate plan:
  --recreate-views      as in migrate push
  --json                print the plan as one JSON document
  --check               exit 2 when the plan has a statement
  --fail-on warning     exit 1 when the plan has a warning
  --rename, --rename-table, --no-rename
                        as in migrate generate
introspect:
  --out <path>          the file to write; default introspect.outFile, else stdout
  --force               overwrite the file when it exists
  --print               print to stdout even when introspect.outFile is set
  --check               write nothing; exit 2 when the file differs or is missing
  --casing <mode>       auto, snake_case or none: how column keys are written (default auto)
  --roles <a,b>         PostgreSQL: also read these roles and their grants
sql check, types, build:
  --tsconfig <path>     the config with the contentMappers entry; default tsconfig.json
sql types:
  --check               write nothing; exit 2 when a file is missing, stale or left over
doctor:
  --offline             open no database

Exit codes:
  0 done
  1 an error, or a warning with --fail-on warning
  2 a check found a difference: migrate plan --check, introspect --check,
    migrate check, migrate verify --shadow, sql types --check

Examples:
  sumak init --dialect pg --driver pg
  sumak migrate generate --name add_posts
  sumak migrate check
  sumak migrate up --env production
  sumak migrate push --allow-destructive
  sumak introspect --out src/schema.generated.ts
  sumak sql types --check
  sumak doctor
`
