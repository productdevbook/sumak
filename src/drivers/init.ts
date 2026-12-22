/** How the session of a connection keeps a mark of its own. */
export interface SessionMark<C> {
  read(connection: C, name: string): Promise<boolean>
  write(connection: C, name: string): Promise<unknown>
}

/**
 * {@link once} for a client that does not say which connection it lends: the session on the server
 * keeps the mark, and a session that was reset is set up again.
 */
export function onceInSession<C>(
  init: ((connection: C) => unknown) | undefined,
  mark: SessionMark<C>,
): ((connection: C) => Promise<void>) | undefined {
  if (init === undefined) return undefined
  // Two processes may share a session behind a pooler.
  const name = `sumak_init_${Math.random().toString(36).slice(2)}`
  return async (connection) => {
    if (await mark.read(connection, name)) return
    await init(connection)
    await mark.write(connection, name)
  }
}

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
