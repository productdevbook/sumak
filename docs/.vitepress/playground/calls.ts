/** What calls.ts needs of a Worker. */
export interface Port {
  postMessage(message: unknown): void
  terminate(): void
  addEventListener(type: "message" | "error", listener: (event: any) => void): void
}

export type FromWorker =
  | { readonly ready: true }
  | { readonly id: number; readonly value: unknown }
  | { readonly id: number; readonly error: string }

export interface Calls {
  call(method: string, args: readonly unknown[]): Promise<unknown>
  stop(): void
}

/**
 * Calls the methods of a worker. A worker that is ready and gives no answer for `limitMs` is
 * stopped, since code of a URL can keep the type checker busy without an end; the next call opens
 * a new one.
 */
export function startCalls(open: () => Port, limitMs = 30_000): Calls {
  const waiting = new Map<number, PromiseWithResolvers<unknown>>()
  let last = 0
  let ready = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let worker: Port | undefined

  const drop = (reason: string): void => {
    clearTimeout(timer)
    worker?.terminate()
    worker = undefined
    const calls = [...waiting.values()]
    waiting.clear()
    for (const { reject } of calls) reject(new Error(reason))
  }
  const watch = (): void => {
    clearTimeout(timer)
    if (ready && waiting.size > 0)
      timer = setTimeout(
        () => drop(`TypeScript was stopped: it gave no answer for ${limitMs / 1000} seconds.`),
        limitMs,
      )
  }
  const start = (): Port => {
    const opened = open()
    ready = false
    opened.addEventListener("message", ({ data }: { data: FromWorker }) => {
      if (opened !== worker) return
      if ("ready" in data) ready = true
      else {
        const call = waiting.get(data.id)
        waiting.delete(data.id)
        if ("error" in data) call?.reject(new Error(data.error))
        else call?.resolve(data.value)
      }
      watch()
    })
    opened.addEventListener("error", ({ message }: { message?: string }) => {
      if (opened === worker) drop(`TypeScript failed: ${message || "its worker did not load."}`)
    })
    return opened
  }
  worker = start()

  return {
    call(method, args) {
      worker ??= start()
      const pending = Promise.withResolvers<unknown>()
      waiting.set(++last, pending)
      worker.postMessage({ id: last, method, args })
      if (waiting.size === 1) watch()
      return pending.promise
    },
    stop() {
      clearTimeout(timer)
      waiting.clear()
      worker?.terminate()
    },
  }
}
