const done = new WeakSet<object>()

/** Freezes a node and everything below it except the values bound as parameters. */
export function deepFreeze<N>(node: N): N {
  if (typeof node === "object" && node !== null) freeze(node)
  return node
}

function freeze(node: object): void {
  if (Array.isArray(node)) {
    Object.freeze(node)
    for (const item of node) deepFreeze(item)
    return
  }
  let current = node as Readonly<Record<string, unknown>>
  // The left side of a chain of conditions is one level deeper for each of them.
  while (current["type"] === "binary_op") {
    if (done.has(current)) return
    done.add(current)
    Object.freeze(current)
    deepFreeze(current["right"])
    current = current["left"] as Readonly<Record<string, unknown>>
  }
  switch (current["type"]) {
    case "param":
      if (current["paramType"] !== undefined) Object.freeze(current["paramType"])
      Object.freeze(current)
      return
    case "column_ref":
    case "literal":
    case "star":
      Object.freeze(current)
      return
  }
  if (done.has(current)) return
  done.add(current)
  Object.freeze(current)
  const raw = current["type"] === "raw"
  for (const key of Object.keys(current)) {
    if (!raw || key !== "params") deepFreeze(current[key])
  }
}
