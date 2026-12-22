# Benchmarks

sumak against the installed **kysely** and **drizzle-orm**: what each needs to build and print a statement, to reuse a compiled one, to run one and decode its rows, and to start in a new process, and how large a minimal app is.

CI measures, in the workflow [`bench.yml`](../.github/workflows/bench.yml). It is no required check: it fails when a scenario throws, never on a number.

- On a pull request, add the label `bench`. It runs then, and on every push while the label is there.
- By hand: `gh workflow run bench.yml --ref <branch>`, with `-f base=<commit, branch or tag>` to compare with something else than the commit where the branch left `main`.

**The current table is in the summary of the [latest run](https://github.com/productdevbook/sumak/actions/workflows/bench.yml).** No numbers are kept in the repository. The artifact `bench-results` of a run has the same report as `report.md`, every single time in `results.json`, and the profiles of the head as `*.cpuprofile`.

## Reading the report

| column                                           | what it says                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `sumak (base)`, `sumak (head)`                   | sumak before the change and with it, both built, on the same scenarios                      |
| `kysely`, `drizzle`                              | the versions in `bun.lock`                                                                  |
| `1,234 ±2 %`                                     | the median of the rounds, and half the distance between their quartiles                     |
| `head / base`, `head / kysely`, `head / drizzle` | the time of the head divided by the other one: **below 1 the head is faster**               |
| `≈ 1.01×`                                        | the difference is within noise: do not read anything into it                                |
| `fastest`                                        | the fastest of the three libraries, and with `≈` those whose distance to it is within noise |

A difference counts as noise when it is below 3 %, or when the 95 % interval of the median ratio includes 1. With fewer than six rounds that interval is the range of all ratios, which is a little less sure: 94 % with five, 88 % with four. With about 60 scenarios, two or three still come out on the wrong side by chance: run it again before you act on one line.

The runner is a shared virtual machine, so compare the columns of one report, not two reports.

## How it measures

[`measure.ts`](./measure.ts) works in rounds. In each round every library gets a new process, one after the other, and each round starts with another one. A process runs one library's side of the scenarios, warms all of them up, and only then times each: the compiled code of one library never helps or hurts another, and no scenario is timed while the library has seen only that one. The two sides of a ratio come from the same round, so a slow minute of the machine hits both.

sumak runs from `dist/`, as it is published, like the other two. The last character of every SQL string is read, so a string that was put together with `+=` is joined within the time of the library that made it.

The warm-up goes by time, not by calls, because a library with more code needs longer until V8 has optimised it. The scenarios run in turn, 50 ms each. Each runs for at least 250 ms, and on until the best of its last three turns is no longer 2 % faster than the best before, or until 1 second. The report names what was still getting faster then.

It needs a build and no network:

```bash
bun run build
node bench/measure.ts                     # head, kysely and drizzle; prints the report
node bench/measure.ts --base ../sumak-old # another checkout that is built, as the base
node bench/measure.ts --rounds 0 --profile # only the profiles
```

`--rounds` (at most 15), `--warm` (250 ms, and up to four times that) and `--slice` (8 ms, five for each scenario) set how long it takes. No round starts that would end after `--minutes` (10); in CI that leaves a few rounds of the scenarios, and the report says how many. `--out <directory>` keeps the files of the artifact.

### Where the time goes

`--profile` runs nine scenarios of the head once more, each warmed up and in its own process, under `node --cpu-prof`. The report then lists for each the 25 functions with the most time of their own and the 25 with the most time together with what they call, with file and line in `src/` and the share of the time. The warm-up is not in it, the garbage collector is. CI does this in every run. `--profile-ms` (2000) is how long each is recorded.

It also takes the cold start of the bundled PostgreSQL app apart: reading and compiling the file, evaluating the library, making the schema and the instance, and the first query. The times come from 15 new processes of each library without a profiler; the functions come from 8 profiled starts of sumak, `cold-pg-bundled-*.cpuprofile`, whose bundle keeps its names.

## What it measures

**Building and printing a statement**: 48 scenarios, in the [table below](#the-48-statements). Every call builds the query again, and the structure of a statement is the same in every call. sumak keeps the text of a structure it has compiled twice, unless the key does not cover it: from the third call on it writes the key of the statement, finds the text and converts the values. kysely and drizzle print in every call. This is what a server does that sends the same statements with other values all day.

**A statement no library has seen** (`fresh-*`): four of these shapes with another output name in every call, so that no text can be used again. For sumak it is the whole compile, plus the key that finds nothing. This is what the first two calls of each statement cost, and every call of a program whose statements differ in structure, such as a report builder with free column names. Statements with a part the key does not cover (a SQL template that binds a value of its own, `distinctOn()`, `db.values()`) cost this much every time too, and so do all statements of an instance with a compile hook or a plugin whose rewriting depends on more than the statement (`caslAuthz`, or one of your own).

**A statement compiled once** (`prepared-*`): `.toCompiled()` of sumak, a compiled query of kysely, `.prepare()` of drizzle. A call only puts its values in.

**A whole call that returns rows** (`run-*`, `run-prepared-*`): from the call to the decoded rows, with 1, 100 and 1,000 rows of six columns: `integer`, `text`, `bigint`, `boolean`, `timestamptz` and `jsonb`. Each library uses its own node-postgres adapter. Behind it is a pool that opens no socket and answers with the text PostgreSQL would send, read by node-postgres' own `Result` class.

**The first 100 calls** (`first-100-*`): five of these scenarios again, each in a process that has run nothing else, from the first call on and without any warm-up. That is what a server meets after a deploy, and a function after each cold start. The time is the mean of the 100 calls; loading the library and setting up its instance come before the clock.

**Cold start** (`cold-*`): the import of a minimal app and its first query in a new process. Node.js is started and the database client is loaded and made before the clock starts. The app of each library does the same work: one table, the library's own adapter for the client, and one select, whose SQL and parameter are checked. On SQL Server kysely gets `tedious` and `tarn` instead of a pool of `mssql`, for which it has no adapter, and makes its pool from them. Once with the files of the package, once with the app bundled into one minified file.

**Size**: that app for each dialect, bundled with esbuild and after gzip, without the database client. It has the adapter for the client in it; [`size.json`](./size.json), the budget `bun run size` checks, has not.

### Where the three are not the same

- drizzle lists the columns of a table where sumak and kysely print `*`.
- kysely has no placeholders. The caller of its compiled query lists the values in their order, and nothing checks or encodes them, so that call costs it next to nothing. It hands a `Date` to the client as it is; sumak and drizzle turn it into text.
- kysely decodes no result. All three return the same values here, but the `bigint` of kysely comes from a type parser given to the pool, which applies to every column of that type.
- drizzle can generate the function that reads a row (`jit: true`). It is on for the prepared calls, where that happens once, and off for the others, where it would happen at every call.
- Some functions have no builder in kysely or drizzle, and are written there with their raw template. That is less work than a typed builder. The report has a note at each of these scenarios.

A scenario in which kysely or drizzle is used worse than its documentation says is a bug: please report it.

[`_scenarios.test.ts`](./_scenarios.test.ts) runs in every CI build. It holds that the three send the same values, print the same clauses and return the same rows, and keeps the SQL of each statement as a snapshot. It exists because for months sumak ignored the arguments of `.where("col", "=", value)` here and was measured on statements without a `WHERE`.

Prisma is not here: it generates a client and has an engine of its own, so there is no such step to compare.

## The benchmarks of sumak alone

```bash
bunx vitest bench --run bench/compile.bench.ts   # the 48 statements, in one process
bunx vitest bench --run bench/prepared.bench.ts  # .toSQL() against .toCompiled()
bunx vitest bench --run bench/plugin.bench.ts    # what each plugin adds to a compile
bunx vitest bench --run bench/run.bench.ts       # what a call adds: the caller's stack, the clock
bunx vitest bench --run bench/decode.bench.ts    # what decoding a page of rows adds
```

These run the sources through vitest and are for work on one part of sumak. `compile.bench.ts` has the three libraries in one process; for a comparison use `measure.ts`.

`PERF_GUARD=1 bunx vitest run bench/regression.test.ts` holds a loose floor for each statement, from [`baseline.json`](./baseline.json). CI does not set `PERF_GUARD`.

## The 48 statements

| name                              | shape                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| select-all                        | `SELECT * FROM users`                                                                            |
| select-where-eq                   | `SELECT id, name FROM users WHERE id = $1`                                                       |
| select-where-and                  | `SELECT * FROM posts WHERE author_id = $1 AND published > $2`                                    |
| join-2-tables                     | `SELECT … FROM posts JOIN users ON posts.author_id = users.id`                                   |
| insert-values                     | `INSERT INTO users (id, name, email, created_at) VALUES (...)`                                   |
| update-where                      | `UPDATE users SET name = $1 WHERE id = $2`                                                       |
| delete-where                      | `DELETE FROM users WHERE id = $1`                                                                |
| select-where-or                   | `SELECT id, name FROM users WHERE id = $1 OR name = $2`                                          |
| select-where-in-small             | `SELECT * FROM users WHERE id IN ($1..$5)`                                                       |
| select-where-in-large             | `SELECT * FROM users WHERE id IN ($1..$100)`                                                     |
| select-order-limit                | `SELECT * FROM users ORDER BY name ASC LIMIT 10 OFFSET 20`                                       |
| select-aggregate                  | `SELECT COUNT(*) AS total, MAX(id) AS hi, AVG(id) AS avg FROM users`                             |
| select-group-having               | `SELECT author_id, COUNT(*) FROM posts GROUP BY author_id HAVING …`                              |
| select-distinct                   | `SELECT DISTINCT name FROM users`                                                                |
| left-join-3-tables                | `SELECT … FROM comments LEFT JOIN posts LEFT JOIN users`                                         |
| select-subquery-in                | `SELECT * FROM posts WHERE author_id IN (SELECT id FROM users …)`                                |
| insert-many-100                   | `INSERT INTO users VALUES (…), (…) × 100`                                                        |
| select-where-deep-and             | 5-clause AND chain on posts                                                                      |
| select-order-desc-limit           | `SELECT * FROM posts ORDER BY published DESC LIMIT 20`                                           |
| cte-single                        | `WITH active AS (SELECT id, name FROM users WHERE id > 0) SELECT * FROM users`                   |
| cte-with-join                     | CTE definition + INNER JOIN against the CTE                                                      |
| select-union                      | `SELECT id, name FROM users UNION SELECT id, name FROM users`                                    |
| select-union-all                  | same with `UNION ALL`                                                                            |
| window-row-number                 | `SELECT id, ROW_NUMBER() OVER (PARTITION BY author_id ORDER BY id) FROM posts`                   |
| upsert-do-update                  | `INSERT … ON CONFLICT (email) DO UPDATE SET name = ?`                                            |
| insert-returning                  | `INSERT … RETURNING id, name`                                                                    |
| select-case-when                  | `SELECT id, CASE WHEN published > 0 THEN 'published' ELSE 'draft' END FROM posts`                |
| select-exists-subquery            | `SELECT … FROM users WHERE EXISTS (SELECT … FROM posts WHERE …)`                                 |
| select-count-distinct             | `SELECT COUNT(DISTINCT author_id) FROM posts`                                                    |
| select-window-rank                | `SELECT id, RANK() OVER (PARTITION BY author_id ORDER BY id) FROM posts`                         |
| select-percentile                 | `SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY published) FROM posts`                       |
| select-named-window               | `SELECT … OVER w, … OVER w FROM posts WINDOW w AS (PARTITION BY … ORDER BY …)`                   |
| select-json-value                 | `SELECT JSON_VALUE(body, '$.name') FROM posts`                                                   |
| select-is-json                    | `SELECT * FROM posts WHERE body IS JSON`                                                         |
| select-count-any-value            | `SELECT author_id, ANY_VALUE(title) FROM posts GROUP BY author_id`                               |
| merge-not-matched-by-source-bench | `MERGE INTO users USING comments … WHEN MATCHED … WHEN NOT MATCHED … WHEN NOT MATCHED BY SOURCE` |
| select-regex-replace              | `SELECT REGEXP_REPLACE(name, '[^a-z]', '', 'g') FROM users`                                      |
| select-extract-month              | `SELECT EXTRACT(MONTH FROM created_at) FROM users`                                               |
| select-date-trunc                 | `SELECT DATE_TRUNC('day', created_at) FROM users`                                                |
| select-stddev-group               | `SELECT author_id, STDDEV(published) FROM posts GROUP BY author_id`                              |
| select-position                   | `SELECT POSITION('@' IN email) FROM users`                                                       |
| select-array-length               | `SELECT array_length(body, 1) FROM posts`                                                        |
| select-power                      | `SELECT POWER(published, 2) FROM posts`                                                          |
| select-from-derived               | `SELECT * FROM (SELECT id, name FROM users WHERE id > 0) AS u`                                   |
| insert-from-select                | `INSERT INTO users (…) SELECT … FROM users`                                                      |
| select-coalesce                   | `SELECT id, COALESCE(name, 'unknown') FROM users`                                                |
| select-group-multi-col            | `SELECT author_id, published, COUNT(*) FROM posts GROUP BY author_id, published`                 |
| scalar-subquery-in-select         | `SELECT id, name, (SELECT COUNT(*) FROM posts) FROM users`                                       |

## Why the database is not in it

These numbers show what a library adds to a query, not how fast an application is. The database and the network between it and the process take their own time for every query, the same with each library. What a library adds matters most when a process has just started, and under CPU pressure.
