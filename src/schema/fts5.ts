import { InvalidSchemaError } from "../errors.ts"
import { ColumnBuilder, serial } from "./column.ts"
import type { ColumnDef } from "./column.ts"
import { bindLater, normalizeKeyDef } from "./table.ts"
import type { Fts5Options, NormalizedTable, TableDefinition } from "./table.ts"

const REFUSED: readonly (readonly [part: string, has: (def: ColumnDef) => boolean])[] = [
  ["a primary key: rowid is the key of an FTS5 table", (d) => d.isPrimaryKey],
  ["serial(): rowid is the column that counts up", (d) => /serial$/i.test(d.dataType)],
  ["a unique constraint", (d) => d.isUnique],
  ["a foreign key", (d) => d.references !== undefined],
  ["a check", (d) => d.check !== undefined],
  ["a default", (d) => d.defaultValue !== undefined || d.defaultExpression !== undefined],
  ["a generated value", (d) => d.isGenerated || d.generated !== undefined],
  ["an identity", (d) => d.identity !== undefined],
  ["a comment", (d) => d.comment !== undefined],
]

/** The types of a primary key that can be the `rowid` of an FTS5 table. */
export const INTEGER_KEY = /^(?:small|big)?(?:integer|int|serial)$/i

/**
 * A SQLite FTS5 table for `defineSchema()`: a table to search with `textSearch()`, `textRank()` and
 * `highlight()`. It has the column `rowid` besides the ones you list.
 *
 * With `content` it is an index on another table: the text stays there, `rowid` is that table's key,
 * and a migration also creates the triggers that keep the index in step. Without `content` it holds
 * the text itself and you write to it like to any table.
 *
 * An FTS5 column has no type and no constraint in the database. `.notNull()`, `.oneOf()` and the
 * column factory only say what TypeScript sees; anything else a column can declare throws.
 *
 * ```ts
 * import { defineSchema, integer, sumak, text } from "sumak"
 * import { fts5, sqliteDialect, textSearch } from "sumak/sqlite"
 *
 * const schema = defineSchema({
 *   tables: {
 *     posts: { id: integer().primaryKey(), title: text().notNull(), body: text().notNull() },
 *     postsSearch: fts5(
 *       "postsSearch",
 *       { title: text().notNull(), body: text().notNull() },
 *       { content: "posts", tokenize: "porter unicode61" },
 *     ),
 *   },
 * })
 * const db = sumak({ dialect: sqliteDialect(), schema })
 *
 * db.selectFrom("postsSearch")
 *   .select("rowid", "title")
 *   .where(({ postsSearch }) => textSearch([postsSearch.body], "sqlite"))
 *   .toSQL()
 * // SELECT "rowid", "title" FROM "postsSearch"
 * //   WHERE ("body" MATCH ('"' || replace(replace(?, '"', '""'), ' ', '" "') || '"'))
 * ```
 */
export function fts5<
  TName extends string,
  TColumns extends Record<string, ColumnBuilder<any, any, any>>,
>(
  name: TName,
  columns: TColumns,
  options: Fts5Options<NoInfer<keyof TColumns & string>> = {},
): TableDefinition<
  TName,
  TColumns & { rowid: ColumnBuilder<number, number | undefined, number, true> },
  never
> {
  const refuse = (reason: string): never => {
    throw new InvalidSchemaError(`fts5("${name}"): ${reason}`)
  }
  const keys = Object.keys(columns)
  if (keys.length === 0) refuse("an FTS5 table needs a column")
  for (const [key, builder] of Object.entries(columns)) {
    for (const used of [key, builder._def.name ?? key]) {
      const lower = used.toLowerCase()
      if (lower === "rowid" || lower === "rank" || lower === name.toLowerCase()) {
        refuse(
          `a column cannot be named "${used}"; SQLite gives the table a hidden one of that name`,
        )
      }
    }
    const refused = REFUSED.find(([, has]) => has(builder._def))
    if (refused !== undefined) refuse(`column "${key}" cannot have ${refused[0]}`)
  }
  checkOptions(options, keys, refuse)
  const fts5 = Object.freeze({ ...options })
  bindLater(fts5, bind)
  return Object.freeze({ name, columns: { rowid: serial().primaryKey(), ...columns }, fts5 })
}

function checkOptions(
  options: Fts5Options,
  columns: readonly string[],
  refuse: (reason: string) => never,
): void {
  const { content, contentRowid, sync, unindexed = [], tokenize, prefix = [], detail } = options
  if (content === "") {
    refuse("a contentless table returns NULL for every column, so it cannot be declared")
  }
  if (content === undefined && (contentRowid !== undefined || sync !== undefined)) {
    refuse("contentRowid and sync need content, the table that holds the text")
  }
  const unknown = unindexed.find((column) => !columns.includes(column))
  if (unknown !== undefined) refuse(`unindexed names "${unknown}", which is not a column`)
  if (tokenize !== undefined && tokenize.trim() === "") refuse("tokenize is empty")
  if (prefix.some((n) => !Number.isInteger(n) || n < 1 || n > 999)) {
    refuse("prefix takes whole numbers from 1 to 999")
  }
  if (detail !== undefined && !["full", "column", "none"].includes(detail)) {
    refuse('detail is "full", "column" or "none"')
  }
}

/** Checks the table against the one it indexes, whose column names are the ones SQLite reads. */
function bind(
  name: string,
  table: NormalizedTable,
  tables: Readonly<Record<string, NormalizedTable>>,
): NormalizedTable {
  const fts5 = { ...table.fts5 }
  if (fts5.content === undefined) return { ...table, fts5 }
  const { content } = fts5
  const refuse = (reason: string): never => {
    throw new InvalidSchemaError(`fts5("${name}"): ${reason}`)
  }
  const source = Object.hasOwn(tables, content) ? tables[content] : undefined
  if (source === undefined || source.catalog !== undefined || source.fts5 !== undefined) {
    return refuse(`content names "${content}", which is not a plain table of this schema`)
  }
  const columns: Record<string, ColumnBuilder<any, any, any>> = {}
  for (const [key, builder] of Object.entries(table.columns)) {
    if (key === "rowid") {
      columns[key] = builder
      continue
    }
    const own = Object.hasOwn(source.columns, key)
      ? source.columns[key]!._def.name
      : refuse(`column "${key}" is not a column of "${content}"`)
    const { name: named, ...def } = builder._def
    if (named !== undefined && named !== own) {
      refuse(`column "${key}" has the name "${content}"."${key}" has; leave out .name()`)
    }
    columns[key] =
      own === undefined ? builder : new ColumnBuilder(def.dataType, { ...def, name: own })
  }
  const contentRowid = fts5.contentRowid ?? integerKey(source)
  if (contentRowid === undefined) {
    return refuse(
      `"${content}" has no primary key of one integer column; name the column with the unique integer of a row in contentRowid`,
    )
  }
  if (!Object.hasOwn(source.columns, contentRowid)) {
    refuse(`contentRowid names "${contentRowid}", which is not a column of "${content}"`)
  }
  return { ...table, columns, fts5: { ...fts5, contentRowid } }
}

function integerKey({ columns, constraints }: NormalizedTable): string | undefined {
  const key =
    constraints?.primaryKey === undefined
      ? Object.keys(columns).filter((column) => columns[column]!._def.isPrimaryKey)
      : normalizeKeyDef(constraints.primaryKey).columns
  const [column] = key
  if (column === undefined || key.length > 1) return undefined
  return INTEGER_KEY.test(columns[column]?._def.dataType ?? "") ? column : undefined
}
