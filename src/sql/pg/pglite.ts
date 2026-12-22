import { EngineSetupError } from "../engine.ts"

/** What sumak uses of `@electric-sql/pglite` to describe SQL files. */
export interface Pglite {
  exec(sql: string): Promise<unknown>
  query<T>(
    sql: string,
    params?: unknown[],
    options?: { parsers: Record<number, (value: string) => unknown> },
  ): Promise<{ rows: T[] }>
  close(): Promise<void>
}

/** The layout of the analysed query tree belongs to a major version; the tests run these. */
const TESTED_MAJORS: readonly number[] = [19]

/** Starts an empty database; `version` is its `server_version_num`. */
export async function loadPglite(
  load: (name: string) => Promise<unknown>,
): Promise<{ readonly pg: Pglite; readonly version: string }> {
  let PGlite: new () => Pglite
  try {
    ;({ PGlite } = (await load("@electric-sql/pglite")) as { PGlite: new () => Pglite })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new EngineSetupError(
      "dialect",
      `SQL files for PostgreSQL are checked with @electric-sql/pglite: add it to devDependencies (${reason})`,
    )
  }
  const pg = new PGlite()
  try {
    const { rows } = await pg.query<{ number: string }>(
      "SELECT current_setting('server_version_num') AS number",
    )
    const version = rows[0]!.number
    const major = Math.floor(Number(version) / 10_000)
    if (!TESTED_MAJORS.includes(major)) {
      throw new EngineSetupError(
        "dialect",
        `this version of sumak reads the queries of PostgreSQL ${TESTED_MAJORS.join(", ")}, and the installed @electric-sql/pglite is PostgreSQL ${major}`,
      )
    }
    return { pg, version }
  } catch (error) {
    await pg.close()
    throw error
  }
}

/** PostgreSQL counts characters, JavaScript UTF-16 units. */
export function unitOffset(text: string, characters: number): number {
  let units = 0
  for (const char of text) {
    if (characters-- <= 0) break
    units += char.length
  }
  return units
}
