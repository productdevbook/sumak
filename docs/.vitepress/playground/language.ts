import type { FromWorker, ToWorker } from "./language.worker.ts"
import type { Service } from "./service.ts"

export type Language = {
  readonly [M in keyof Service]: (
    ...args: Parameters<Service[M]>
  ) => Promise<ReturnType<Service[M]>>
} & { stop(): void }

/** Starts TypeScript in a worker of its own. */
export async function startLanguage(): Promise<Language> {
  const { default: library } = await import("virtual:sumak-playground/library")
  const worker = new Worker(new URL("./language.worker.ts", import.meta.url), { type: "module" })
  const waiting = new Map<number, PromiseWithResolvers<any>>()
  let last = 0
  const send = (message: ToWorker): void => worker.postMessage(message)

  worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
    const call = waiting.get(data.id)
    waiting.delete(data.id)
    if ("error" in data) call?.reject(new Error(data.error))
    else call?.resolve(data.value)
  })
  worker.addEventListener("error", (event) => {
    for (const { reject } of waiting.values())
      reject(new Error(`TypeScript did not start: ${event.message}`))
    waiting.clear()
  })
  send({ library })

  const call =
    <M extends keyof Service>(method: M) =>
    (...args: Parameters<Service[M]>): Promise<ReturnType<Service[M]>> => {
      const pending = Promise.withResolvers<ReturnType<Service[M]>>()
      waiting.set(++last, pending)
      send({ id: last, method, args })
      return pending.promise
    }
  return {
    problems: call("problems"),
    completions: call("completions"),
    info: call("info"),
    compile: call("compile"),
    stop: () => worker.terminate(),
  }
}
