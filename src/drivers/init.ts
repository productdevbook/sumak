/** Runs `init` once for each connection; `undefined` when there is nothing to run. */
export function once<C>(
  init: ((connection: C) => unknown) | undefined,
  identity: (connection: C) => object,
): ((connection: C) => Promise<void>) | undefined {
  if (init === undefined) return undefined
  const known = new WeakMap<object, Promise<void>>()
  return (connection) => {
    const key = identity(connection)
    const running = known.get(key)
    if (running) return running
    const started = (async () => {
      await init(connection)
    })()
    known.set(key, started)
    started.catch(() => known.delete(key))
    return started
  }
}
