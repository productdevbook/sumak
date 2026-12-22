/** Takes off up to `layers` pairs of parentheses that each wrap the whole expression. */
export function stripOuterParens(expr: string, layers: number): string {
  let e = expr.trim()
  for (let i = 0; i < layers; i++) {
    if (!e.startsWith("(") || !e.endsWith(")")) return e
    let depth = 0
    for (let j = 0; j < e.length; j++) {
      if (e[j] === "(") depth++
      else if (e[j] === ")" && --depth === 0 && j !== e.length - 1) return e
    }
    e = e.slice(1, -1).trim()
  }
  return e
}
