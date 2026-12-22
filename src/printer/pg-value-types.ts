import type { ExpressionNode, ParamNode } from "../ast/nodes.ts"
import { mapPreserve } from "../ast/walker.ts"
import { Bound } from "../utils/bind.ts"
import { isInt32 } from "../utils/integer.ts"

const INT64 = 2n ** 63n

/** The type PostgreSQL is told a value has where nothing beside it says so. */
function typeOf(value: unknown): string {
  switch (typeof value) {
    case "boolean":
      return "boolean"
    case "number":
      return isInt32(value) ? "int4" : "float8"
    case "bigint":
      return value >= -INT64 && value < INT64 ? "int8" : "numeric"
    case "object":
      if (value instanceof Date) return "timestamptz"
      if (value instanceof Uint8Array) return "bytea"
      if (!(value instanceof Bound)) return "text"
      if (value.kind === "json") return "jsonb"
      return `${Array.isArray(value.value) ? (commonType(value.value.flat(Infinity)) ?? "text") : "text"}[]`
    default:
      return "text"
  }
}

const NUMBERS = ["int4", "int8", "numeric", "float8"]

/** The type that holds every value, NULL aside; `undefined` when there is none or it is text. */
function commonType(values: readonly unknown[]): string | undefined {
  const types = new Set(values.flatMap((v) => (v === null ? [] : [typeOf(v)])))
  if (types.size === 1) {
    const [type] = types
    return type === "text" ? undefined : type
  }
  const ranks = [...types].map((type) => NUMBERS.indexOf(type))
  return ranks.length === 0 || ranks.includes(-1) ? undefined : NUMBERS[Math.max(...ranks)]
}

function untyped(node: ExpressionNode): node is ParamNode {
  return node.type === "param" && node.castType === undefined
}

/** An argument of a function that takes any type, where PostgreSQL finds none for a bare parameter. */
function typed(node: ExpressionNode): ExpressionNode {
  if (!untyped(node)) return node
  return { ...node, castType: node.codec === undefined ? typeOf(node.value) : "text" }
}

/**
 * Arguments that take their type from each other. With values only PostgreSQL reads all as text, so
 * the greatest of 9 and 10 would be 9. Beside an expression they take its type.
 */
export function typedTogether(args: ExpressionNode[]): ExpressionNode[] {
  if (!args.every((arg) => untyped(arg) && arg.codec === undefined)) return args
  const castType = commonType((args as ParamNode[]).map((arg) => arg.value))
  return castType === undefined ? args : (args as ParamNode[]).map((arg) => ({ ...arg, castType }))
}

const every = (args: ExpressionNode[]): ExpressionNode[] => mapPreserve(args, typed)
const first = (args: ExpressionNode[]): ExpressionNode[] =>
  mapPreserve(args, (arg) => (arg === args[0] ? typed(arg) : arg))

/** What to do with the bare parameters of a call, by the name of the function. */
export const VALUE_ARGS: ReadonlyMap<string, (args: ExpressionNode[]) => ExpressionNode[]> =
  new Map([
    ...["CONCAT", "CONCAT_WS", "FORMAT", "COUNT", "NUM_NULLS", "NUM_NONNULLS"].map(
      (name) => [name, every] as const,
    ),
    ...["JSON_BUILD_OBJECT", "JSONB_BUILD_OBJECT", "JSON_BUILD_ARRAY", "JSONB_BUILD_ARRAY"].map(
      (name) => [name, every] as const,
    ),
    ...["TO_JSON", "TO_JSONB", "JSON_AGG", "JSONB_AGG", "ARRAY_AGG", "ANY_VALUE"].map(
      (name) => [name, every] as const,
    ),
    ...["FIRST_VALUE", "LAST_VALUE", "NTH_VALUE", "LAG", "LEAD"].map(
      (name) => [name, first] as const,
    ),
    ...["COALESCE", "NULLIF", "GREATEST", "LEAST"].map((name) => [name, typedTogether] as const),
  ])
