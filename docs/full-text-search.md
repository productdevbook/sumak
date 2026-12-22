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
// SELECT "id" FROM "posts" WHERE ("title" MATCH ('"' || replace(replace(?, '"', '""'), ' ', '" "') || '"'))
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

## SQLite

`textSearch()` on SQLite needs an FTS5 table. `fts5()` declares one in `defineSchema`; with `content` it is an index on another table, and a migration also creates the triggers that keep it in step.

```ts
import { defineSchema, integer, sumak, text } from "sumak"
import { fts5, sqliteDialect, textSearch } from "sumak/sqlite"

const notes = sumak({
  dialect: sqliteDialect(),
  schema: defineSchema({
    tables: {
      notes: { id: integer().primaryKey(), title: text().notNull(), body: text().notNull() },
      notesSearch: fts5(
        "notesSearch",
        { title: text().notNull(), body: text().notNull() },
        { content: "notes" },
      ),
    },
  }),
})

notes
  .selectFrom("notesSearch")
  .select("rowid", "title")
  .where(({ notesSearch }) => textSearch([notesSearch.title, notesSearch.body], "quick fox"))
  .toSQL()
// SELECT "rowid", "title" FROM "notesSearch" WHERE ("notesSearch" MATCH ('{"title" "body"} : (' || ('"' || replace(replace(?, '"', '""'), ' ', '" "') || '"') || ')'))
// params: ["quick fox"]
```

- `rowid` is the integer primary key of the `content` table.
- A row matches when it has every word of the query in the columns you give. The words are quoted, so text a user typed is never read as FTS5 syntax.
- `{ mode: "boolean" }` hands the query over as FTS5 syntax (`sql*`, `a OR b`, `"a phrase"`). Do not pass a user's text in it: what FTS5 cannot read is an error, and the text can name other columns.
- `multiTenant`, `caslAuthz` and `softDelete` on the `content` table filter the search too. An FTS5 table without `content` is listed like any other table.
- `INSERT OR REPLACE` on the `content` table leaves the old text in the index unless `PRAGMA recursive_triggers` is on.

On SQLite the call is `highlight(search, { column: 0, start, stop })`, with the index of the column in the FTS5 table, and that table is in FROM without an alias. `highlight` does not escape HTML in the text around the match.

## Similar text (pg_trgm)

On PostgreSQL with `CREATE EXTENSION pg_trgm`, trigrams find text that is spelled a little differently:

```ts
import { trigramDistance, trigramSimilar } from "sumak/pg"

db.selectFrom("users")
  .select("id")
  .where(({ users }) => trigramSimilar(users.name, "jon"))
  .orderBy(({ users }) => trigramDistance(users.name, "jon"))
  .toSQL()
// SELECT "id" FROM "users" WHERE ("name" % $1::text) ORDER BY ("name" <-> $2::text) ASC
// params: ["jon","jon"]
```

| Compares the query with | Condition                          | Likeness, 0 to 1              | Distance, for ORDER BY                |
| ----------------------- | ---------------------------------- | ----------------------------- | ------------------------------------- |
| the whole text          | `trigramSimilar` (`%`)             | `trigramSimilarity`           | `trigramDistance` (`<->`)             |
| the best part of it     | `trigramWordSimilar` (`%>`)        | `trigramWordSimilarity`       | `trigramWordDistance` (`<->>`)        |
| whole words of it       | `trigramStrictWordSimilar` (`%>>`) | `trigramStrictWordSimilarity` | `trigramStrictWordDistance` (`<->>>`) |

- The column comes first, the text you look for second.
- How alike two texts must be is a setting of the server, such as `pg_trgm.similarity_threshold`.
- An index needs an operator class: `{ name: "users_name_trgm", columns: [{ column: "name", opclass: "gin_trgm_ops" }], using: "gin" }`. With `gist` and `gist_trgm_ops` it also serves the order by distance.
