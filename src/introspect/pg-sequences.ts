import type { Driver } from "../driver/types.ts"
import type { IntrospectedSequence } from "./types.ts"

export interface SequenceRow {
  ns: string
  name: string
  type: IntrospectedSequence["dataType"]
  start: string
  inc: string
  min: string
  max: string
  cache: string
  cycle: boolean
}

/** The sequences of `namespaces` that match `where`; `extra` is SQL added to the select list. */
export async function sequenceRows<R extends SequenceRow = SequenceRow>(
  driver: Driver,
  namespaces: readonly string[],
  where: string,
  extra = "",
): Promise<R[]> {
  return (await driver.query(
    `SELECT n.nspname AS ns, c.relname AS name, format_type(sq.seqtypid, NULL) AS type,
            sq.seqstart::text AS start, sq.seqincrement::text AS inc, sq.seqmin::text AS min,
            sq.seqmax::text AS max, sq.seqcache::text AS cache, sq.seqcycle AS cycle${extra}
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_sequence sq ON sq.seqrelid = c.oid
      WHERE c.relkind = 'S' AND n.nspname IN (${namespaces.map((_, i) => `$${i + 1}`).join(", ")})
        AND ${where}
      ORDER BY n.nspname, c.relname`,
    [...namespaces],
  )) as unknown as R[]
}
