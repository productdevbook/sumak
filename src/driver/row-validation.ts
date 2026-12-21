import { InvalidArgumentError, ResultValidationError } from "../errors.ts"
import type { StandardSchemaIssue, StandardSchemaV1 } from "../schema/standard-schema.ts"
import type { Row } from "./types.ts"

export function assertStandardSchema(schema: unknown): void {
  const standard = (schema as Partial<StandardSchemaV1> | null | undefined)?.["~standard"]
  if (typeof standard?.validate !== "function") {
    throw new InvalidArgumentError(
      ".validateWith() takes a Standard Schema: a zod, valibot or arktype schema, or one from sumak/validate.",
    )
  }
}

type Segment = NonNullable<StandardSchemaIssue["path"]>[number]

const keyOf = (segment: Segment): PropertyKey =>
  typeof segment === "object" ? segment.key : segment

// A library may put the input on an issue or a path segment, so only the documented parts are kept.
const plain = ({ message, path }: StandardSchemaIssue) =>
  path === undefined ? { message } : { message, path: path.map(keyOf) }

/** The row a schema makes of `row`; the row itself when there is no schema. */
export async function validatedRow(
  schema: StandardSchemaV1 | undefined,
  row: Row,
  rowIndex: number,
): Promise<Row> {
  if (schema === undefined) return row
  const result = await schema["~standard"].validate(row)
  if (result.issues !== undefined) {
    throw new ResultValidationError({ rowIndex, issues: result.issues.map(plain) })
  }
  return result.value as Row
}

/** Every row through {@link validatedRow}, one after the other. */
export async function validatedRows(
  schema: StandardSchemaV1 | undefined,
  rows: Row[],
): Promise<Row[]> {
  if (schema === undefined) return rows
  const out: Row[] = []
  for (const [i, row] of rows.entries()) out.push(await validatedRow(schema, row, i))
  return out
}

const rowSchemas = new WeakMap<object, StandardSchemaV1>()

/** Remembers the schema of a compiled query, so another instance that runs it validates as well. */
export function withRowSchema<Q extends object>(query: Q, schema: StandardSchemaV1 | undefined): Q {
  if (schema !== undefined) rowSchemas.set(query, schema)
  return query
}

export function rowSchemaOf(query: object): StandardSchemaV1 | undefined {
  return rowSchemas.get(query)
}
