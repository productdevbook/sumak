# Full-Text Search

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

`textSearch(columns, query, options?)`. Same call, the dialect's syntax:

```ts
import { textSearch } from "sumak/pg"

db.selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT "id" FROM "posts" WHERE (to_tsvector("title") @@ to_tsquery($1))
// params: ["alice"]

mysqlDb
  .selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT `id` FROM `posts` WHERE MATCH(`title`) AGAINST(?)
// params: ["alice"]

sqliteDb
  .selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT "id" FROM "posts" WHERE ("title" MATCH ?)
// params: ["alice"]

mssqlDb
  .selectFrom("posts")
  .select("id")
  .where(({ posts }) => textSearch([posts.title], "alice"))
  .toSQL()
// SELECT [id] FROM [posts] WHERE CONTAINS(([title]), @p0)
// params: ["alice"]
```

On PostgreSQL `{ mode: "web" }` reads the query as a search box does (`websearch_to_tsquery`): quotes, `or` and a leading `-`.

`textRank(search)` and `highlight` exist on PostgreSQL and SQLite. A larger rank is a better match on both.

```ts
import { highlight, textRank, textSearch } from "sumak/pg"

db.selectFrom("posts")
  .select(({ posts }) => {
    const search = textSearch([posts.title], "alice", { mode: "web" })
    return {
      rank: textRank(search),
      title: highlight(posts.title, search, { start: "<b>", stop: "</b>" }),
    }
  })
  .toSQL()
// SELECT ts_rank(to_tsvector("title"), websearch_to_tsquery($1)) AS "rank", ts_headline("title", websearch_to_tsquery($2), $3) AS "title" FROM "posts"
// params: ["alice","alice","StartSel=\"<b>\", StopSel=\"</b>\""]
```

On SQLite the call is `highlight(search, { column: 0, start, stop })`, with the index of the column in the FTS5 table, and that table is in FROM without an alias. `highlight` does not escape HTML in the text around the match.
