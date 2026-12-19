const done = new WeakSet<object>()

export function deepFreeze<N>(node: N): N {
  if (typeof node !== "object" || node === null || done.has(node)) return node
  done.add(node)
  Object.freeze(node)
  const type = (node as { type?: unknown }).type
  for (const [key, value] of Object.entries(node)) {
    if (type === "param" && (key === "value" || key === "codec")) continue
    if (type === "raw" && key === "params") continue
    deepFreeze(value)
  }
  return node
}
