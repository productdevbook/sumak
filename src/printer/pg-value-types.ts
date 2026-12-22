import type { ExpressionNode, FunctionCallNode, ParamNode } from "../ast/nodes.ts"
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

/** A number as PostgreSQL compares and stores it beside a column: `float8` would round the column. */
function exactTypeOf(value: unknown): string {
  if (typeof value !== "number" || isInt32(value)) return typeOf(value)
  return Number.isSafeInteger(value) ? "int8" : "numeric"
}

const NUMBERS = ["int4", "float8", "int8", "numeric"]

/** The type that holds every value, NULL aside; `undefined` when there is none or it is text. */
function commonType(values: readonly unknown[], type = typeOf): string | undefined {
  const types = new Set(values.flatMap((v) => (v === null ? [] : [type(v)])))
  if (types.size === 1) {
    const [only] = types
    return only === "text" ? undefined : only
  }
  // Neither holds every value of the other.
  if (types.has("float8") && types.has("int8")) types.add("numeric")
  const ranks = [...types].map((name) => NUMBERS.indexOf(name))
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
export function typedTogether(args: ExpressionNode[], type = typeOf): ExpressionNode[] {
  if (!args.every((arg) => untyped(arg) && arg.codec === undefined)) return args
  const castType = commonType(
    (args as ParamNode[]).map((arg) => arg.value),
    type,
  )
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
    ...["COALESCE", "NULLIF", "GREATEST", "LEAST"].map(
      (name) => [name, (args: ExpressionNode[]) => typedTogether(args)] as const,
    ),
  ])

const PICKS_ONE: ReadonlySet<string> = new Set(["COALESCE", "NULLIF", "GREATEST", "LEAST"])
const COMPARES: ReadonlySet<string> = new Set(["GREATEST", "LEAST"])

function picksOne(node: ExpressionNode): node is FunctionCallNode {
  return node.type === "function_call" && PICKS_ONE.has(node.name.toUpperCase())
}

/** Values alone in a call or an array beside a column, with number types that lose no digit of it. */
export function exactValues(node: ExpressionNode): ExpressionNode {
  if (node.type === "quantified") {
    const operand = exactValues(node.operand as ExpressionNode)
    return operand === node.operand ? node : { ...node, operand: operand as typeof node.operand }
  }
  if (node.type === "array_expr") {
    const elements = typedTogether(node.elements, exactTypeOf)
    return elements === node.elements ? node : { ...node, elements }
  }
  if (!picksOne(node)) return node
  const args = typedTogether(node.args, exactTypeOf)
  return args === node.args ? node : { ...node, args }
}

/** Calls and arrays whose bare values get no type. */
const UNTYPED = new WeakSet<ExpressionNode>()

export function staysUntyped(node: ExpressionNode): boolean {
  return UNTYPED.has(node)
}

/**
 * Values alone under a cast: the cast reads them as they were bound. `float8` first would round a
 * number, and `timestamptz` first would move a date to the time zone of the session.
 */
export function valuesUnderCast(node: ExpressionNode): ExpressionNode {
  if (node.type !== "array_expr" && !picksOne(node)) return node
  if (node.type === "function_call" && COMPARES.has(node.name.toUpperCase())) {
    const exact = exactValues(node) as FunctionCallNode
    const [arg] = exact.args
    const dated = arg?.type === "param" && arg.castType === "timestamptz"
    if (!dated) return exact
  }
  const copy = { ...node }
  UNTYPED.add(copy)
  return copy
}
