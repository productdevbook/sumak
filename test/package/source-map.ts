export interface Segment {
  readonly line: number
  readonly column: number
  readonly source: number
  readonly sourceLine: number
  readonly sourceColumn: number
}

const DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function decodeVlq(text: string): number[] {
  const values: number[] = []
  let value = 0
  let shift = 0
  for (const char of text) {
    const digit = DIGITS.indexOf(char)
    value += (digit & 31) << shift
    shift += 5
    if (digit & 32) continue
    values.push(value & 1 ? -(value >> 1) : value >> 1)
    value = 0
    shift = 0
  }
  return values
}

/** Lines and columns are zero-based, as in the source map format. */
export function decodeMappings(mappings: string): Segment[] {
  const segments: Segment[] = []
  let source = 0
  let sourceLine = 0
  let sourceColumn = 0
  mappings.split(";").forEach((group, line) => {
    let column = 0
    for (const encoded of group.split(",")) {
      if (encoded === "") continue
      const [columnDelta, sourceDelta, lineDelta, sourceColumnDelta] = decodeVlq(encoded)
      column += columnDelta!
      if (sourceDelta === undefined) continue
      source += sourceDelta
      sourceLine += lineDelta!
      sourceColumn += sourceColumnDelta!
      segments.push({ line, column, source, sourceLine, sourceColumn })
    }
  })
  return segments
}
