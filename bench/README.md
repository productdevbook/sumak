# Benchmarks

sumak against the installed **kysely** and **drizzle-orm**: what each needs to build and print a statement, to reuse a compiled one, to run one and decode its rows, and to start in a new process, and how large a minimal app is.

CI measures, in the workflow [`bench.yml`](../.github/workflows/bench.yml). It is no required check: it fails when a scenario throws, never on a number.

- On a pull request, add the label `bench`. It runs then, and on every push while the label is there.
- By hand: `gh workflow run bench.yml --ref <branch>`, with `-f base=<commit, branch or tag>` to compare with something else than the commit where the branch left `main`.

The report is in the summary of the run, and every single time is in its artifact `bench-results`.

## Reading the report

| column                                           | what it says                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `sumak (base)`, `sumak (head)`                   | sumak before the change and with it, both built, on the same scenarios                      |
| `kysely`, `drizzle`                              | the versions in `bun.lock`                                                                  |
| `1,234 ±2 %`                                     | the median of the rounds, and half the distance between their quartiles                     |
| `head / base`, `head / kysely`, `head / drizzle` | the time of the head divided by the other one: **below 1 the head is faster**               |
| `≈ 1.01×`                                        | the difference is within noise: do not read anything into it                                |
| `fastest`                                        | the fastest of the three libraries, and with `≈` those whose distance to it is within noise |

A difference counts as noise when it is below 3 %, or when the 95 % interval of the median ratio includes 1. With about 60 scenarios, two or three still come out on the wrong side by chance: run it again before you act on one line.

The runner is a shared virtual machine, so compare the columns of one report, not two reports.

## How it measures

[`measure.ts`](./measure.ts) works in rounds. In each round every library gets a new process, one after the other, and each round starts with another one. A process loads one library's side of the scenarios, warms all of them up, and only then times each: the compiled code of one library never helps or hurts another, and no scenario is timed while the library has seen only that one. The two sides of a ratio come from the same round, so a slow minute of the machine hits both.

sumak runs from `dist/`, as it is published, like the other two. The last character of every SQL string is read, so a string that was put together with `+=` is joined within the time of the library that made it.

It needs a build and no network:

```bash
bun run build
node bench/measure.ts                     # head, kysely and drizzle; prints the report
node bench/measure.ts --base ../sumak-old # another checkout that is built, as the base
```

`--rounds` (15), `--warm` (20 ms) and `--slice` (8 ms, five for each scenario) set how long it takes, and `--minutes` (9) when it starts no more rounds. The report says how many rounds it made.

## What it measures

**Building and printing a statement**: 48 scenarios, in the [table below](#the-48-statements). Every call builds the query again.

**A statement compiled once** (`prepared-*`): `.toCompiled()` of sumak, a compiled query of kysely, `.prepare()` of drizzle. A call only puts its values in.

**A whole call that returns rows** (`run-*`, `run-prepared-*`): from the call to the decoded rows, with 1, 100 and 1,000 rows of six columns: `integer`, `text`, `bigint`, `boolean`, `timestamptz` and `jsonb`. Each library uses its own node-postgres adapter. Behind it is a pool that opens no socket and answers with the text PostgreSQL would send, read by node-postgres' own `Result` class.

**Cold start** (`cold-*`): the import of a minimal app and its first query in a new process. Node.js and the database client are loaded before the clock starts. Once with the files of the package, once with the app bundled into one minified file.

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

## Results of 2026-08-21

Compile throughput on a Linux x86-64 laptop, Node 24, vitest 4.1.11, against
**kysely 0.29.5** and **drizzle-orm 1.0.0-rc.4**. Numbers drift across machines and move
with every competitor release — treat the **relative ordering** as the signal, not the
absolute hz, and re-run before quoting them.

| scenario                            | sumak (hz) | kysely (hz) | drizzle (hz) | vs kysely | vs drizzle |
| ----------------------------------- | ---------: | ----------: | -----------: | --------: | ---------: |
| `select-all`                        |    660,217 |     656,148 |       45,980 | **1.01×** | **14.36×** |
| `select-where-eq`                   |    279,757 |     278,645 |       47,893 | **1.00×** |  **5.84×** |
| `select-where-and`                  |    170,452 |     263,903 |       23,967 |     0.65× |  **7.11×** |
| `join-2-tables`                     |    186,977 |     134,592 |       29,156 | **1.39×** |  **6.41×** |
| `insert-values`                     |    296,182 |     220,500 |       53,962 | **1.34×** |  **5.49×** |
| `update-where`                      |    282,835 |     259,077 |       50,258 | **1.09×** |  **5.63×** |
| `delete-where`                      |    328,023 |     433,579 |      106,158 |     0.76× |  **3.09×** |
| `select-where-or`                   |    210,574 |     135,048 |       29,963 | **1.56×** |  **7.03×** |
| `select-where-in-small`             |    246,646 |     274,988 |       29,172 |     0.90× |  **8.45×** |
| `select-where-in-large`             |     64,345 |     123,568 |        6,054 |     0.52× | **10.63×** |
| `select-order-limit`                |    424,463 |     247,101 |       34,937 | **1.72×** | **12.15×** |
| `select-aggregate`                  |    203,936 |     143,441 |       37,733 | **1.42×** |  **5.40×** |
| `select-group-having`               |    193,709 |     106,482 |       34,447 | **1.82×** |  **5.62×** |
| `select-distinct`                   |    480,007 |     399,421 |       75,117 | **1.20×** |  **6.39×** |
| `left-join-3-tables`                |    131,378 |      93,322 |       19,461 | **1.41×** |  **6.75×** |
| `select-subquery-in`                |    222,901 |     169,853 |       18,210 | **1.31×** | **12.24×** |
| `insert-many-100`                   |     11,115 |       8,075 |        1,100 | **1.38×** | **10.11×** |
| `select-where-deep-and`             |     85,901 |     125,828 |       16,083 |     0.68× |  **5.34×** |
| `select-order-desc-limit`           |    365,796 |     215,213 |       28,181 | **1.70×** | **12.98×** |
| `cte-single`                        |    136,143 |     132,844 |       14,774 | **1.02×** |  **9.22×** |
| `select-union`                      |    229,183 |     157,495 |       18,241 | **1.46×** | **12.56×** |
| `select-union-all`                  |    218,287 |     181,116 |       16,918 | **1.21×** | **12.90×** |
| `cte-with-join`                     |    107,613 |      84,624 |       12,543 | **1.27×** |  **8.58×** |
| `select-from-derived`               |    207,222 |     187,390 |       19,840 | **1.11×** | **10.44×** |
| `insert-from-select`                |    283,199 |     115,438 |       29,266 | **2.45×** |  **9.68×** |
| `select-coalesce`                   |    211,628 |     166,711 |       51,431 | **1.27×** |  **4.11×** |
| `select-group-multi-col`            |    205,110 |      94,395 |       23,668 | **2.17×** |  **8.67×** |
| `scalar-subquery-in-select`         |    171,606 |     124,589 |       23,564 | **1.38×** |  **7.28×** |
| `select-exists-subquery`            |    202,500 |     108,088 |       13,823 | **1.87×** | **14.65×** |
| `select-case-when`                  |    137,560 |     109,389 |       42,195 | **1.26×** |  **3.26×** |
| `upsert-do-update`                  |    186,542 |     140,553 |       31,058 | **1.33×** |  **6.01×** |
| `insert-returning`                  |    240,811 |     120,096 |       25,463 | **2.01×** |  **9.46×** |
| `window-row-number`                 |    207,893 |     130,888 |       45,630 | **1.59×** |  **4.56×** |
| `select-count-distinct`             |    302,101 |     205,617 |       64,115 | **1.47×** |  **4.71×** |
| `select-window-rank`                |    193,228 |     130,774 |       44,689 | **1.48×** |  **4.32×** |
| `select-percentile`                 |    265,929 |     313,584 |       70,427 |     0.85× |  **3.78×** |
| `select-named-window`               |    141,633 |     176,590 |       42,127 |     0.80× |  **3.36×** |
| `select-json-value`                 |    266,466 |     322,727 |       70,731 |     0.83× |  **3.77×** |
| `select-is-json`                    |    300,231 |     311,738 |       32,100 |     0.96× |  **9.35×** |
| `select-count-any-value`            |    220,776 |     200,101 |       42,975 | **1.10×** |  **5.14×** |
| `merge-not-matched-by-source-bench` |     88,433 |      92,442 |       40,157 |     0.96× |  **2.20×** |
| `select-regex-replace`              |    202,404 |     301,809 |       65,606 |     0.67× |  **3.09×** |
| `select-extract-month`              |    263,841 |     226,977 |       60,999 | **1.16×** |  **4.33×** |
| `select-date-trunc`                 |    204,112 |     253,261 |       58,342 |     0.81× |  **3.50×** |
| `select-stddev-group`               |    148,696 |     215,998 |       42,889 |     0.69× |  **3.47×** |
| `select-position`                   |    258,278 |     274,363 |       56,976 |     0.94× |  **4.53×** |
| `select-array-length`               |    234,146 |     303,484 |       60,450 |     0.77× |  **3.87×** |
| `select-power`                      |    249,375 |     296,462 |       65,713 |     0.84× |  **3.79×** |

**sumak wins 32 of 48.** The 16 it loses to kysely are listed below with the margin;
against drizzle it is faster everywhere, by 2.20× to 14.65×.

| kysely wins                         |    by |
| ----------------------------------- | ----: |
| `select-where-in-large`             | 1.92× |
| `select-where-and`                  | 1.55× |
| `select-regex-replace`              | 1.49× |
| `select-where-deep-and`             | 1.46× |
| `select-stddev-group`               | 1.45× |
| `delete-where`                      | 1.32× |
| `select-array-length`               | 1.30× |
| `select-named-window`               | 1.25× |
| `select-date-trunc`                 | 1.24× |
| `select-json-value`                 | 1.21× |
| `select-power`                      | 1.19× |
| `select-percentile`                 | 1.18× |
| `select-where-in-small`             | 1.11× |
| `select-position`                   | 1.06× |
| `merge-not-matched-by-source-bench` | 1.05× |
| `select-is-json`                    | 1.04× |

These numbers are from before `measure.ts` and stay until there are new ones from CI. Read them with care:

- They came from one process that ran all three libraries, with sumak from its sources and not from `dist/`.
- Some statements were not equal then, and are now: drizzle read more columns in `cte-single` and had no window at all in `select-named-window`, its `merge-not-matched-by-source-bench` was no valid SQL, and kysely's was a raw template although kysely has a builder for it. In `select-case-when`, `select-coalesce` and `select-power`, kysely or drizzle sent parameters where sumak printed literals.

The two paths of sumak, measured the same way:

| scenario                | `toSQL()` | `toCompiled()` |     |
| ----------------------- | --------: | -------------: | --: |
| `select-all`            |    1438ns |           51ns | 28× |
| `select-where-eq`       |    3291ns |           58ns | 57× |
| `select-where-deep-and` |   10614ns |          148ns | 72× |
| `insert-values`         |    3356ns |           63ns | 53× |
| `update-where`          |    3481ns |           59ns | 59× |

## Why the database is not in it

A whole query against PGlite in the same process took about 330 µs when it was measured, and the compile was about 1 % of that. Behind a socket the share is smaller still. These numbers show what a library adds to a query, not how fast an application is. That matters most on a cold start, when a process builds every query for the first time, and under CPU pressure.
