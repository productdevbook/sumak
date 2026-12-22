import { startCalls } from "./calls.ts"
import type { ToWorker } from "./language.worker.ts"
import type { Service } from "./service.ts"

export type Language = {
  readonly [M in keyof Service]: (
    ...args: Parameters<Service[M]>
  ) => Promise<ReturnType<Service[M]>>
} & { stop(): void }

/** Starts TypeScript in a worker of its own. */
export async function startLanguage(): Promise<Language> {
  const { default: library } = await import("virtual:sumak-playground/library")
  const calls = startCalls(() => {
    const worker = new Worker(new URL("./language.worker.ts", import.meta.url), { type: "module" })
    worker.postMessage({ library } satisfies ToWorker)
    return worker
  })
  const call =
    <M extends keyof Service>(method: M) =>
    (...args: Parameters<Service[M]>) =>
      calls.call(method, args) as Promise<ReturnType<Service[M]>>
  return {
    problems: call("problems"),
    completions: call("completions"),
    info: call("info"),
    compile: call("compile"),
    stop: calls.stop,
  }
}
