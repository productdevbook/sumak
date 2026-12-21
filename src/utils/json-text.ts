type Reviver = (key: string, value: unknown, context?: { readonly source?: string }) => unknown

const exactIntegers: Reviver = (_key, value, context) =>
  typeof value === "number" &&
  !Number.isSafeInteger(value) &&
  context?.source !== undefined &&
  /^-?\d+$/.test(context.source)
    ? context.source
    : value

/**
 * `JSON.parse`, with an integer beyond 2^53 as its digits where the runtime gives a reviver the
 * source text: what mysql2 does with `supportBigNumbers`.
 *
 * @internal
 */
export function parseJsonText(text: string): unknown {
  return /\d{16}/.test(text)
    ? JSON.parse(text, exactIntegers as (key: string, value: unknown) => unknown)
    : JSON.parse(text)
}
