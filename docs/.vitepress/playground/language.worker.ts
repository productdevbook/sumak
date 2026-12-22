import type { FromWorker } from "./calls.ts"
import { createService } from "./service.ts"
import type { Service } from "./service.ts"

export type ToWorker =
  | { readonly library: Readonly<Record<string, string>> }
  | { readonly id: number; readonly method: keyof Service; readonly args: readonly unknown[] }

let service: Service | undefined

addEventListener("message", ({ data }: MessageEvent<ToWorker>) => {
  if ("library" in data) {
    service = createService(data.library)
    postMessage({ ready: true } satisfies FromWorker)
    return
  }
  const { id, method, args } = data
  try {
    const run = service![method] as (...args: readonly unknown[]) => unknown
    postMessage({ id, value: run(...args) } satisfies FromWorker)
  } catch (error) {
    postMessage({ id, error: String(error) } satisfies FromWorker)
  }
})
