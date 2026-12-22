import { Worker } from "node:worker_threads"

import type { MysqlFlavor } from "./engine.ts"
import type { SchemaInfo } from "./schema-info.ts"

export interface SchemaRequest {
  readonly file: string
  readonly dialect: string
  readonly flavor: MysqlFlavor
}

/** `files` holds every module of the project that was read, also when loading failed. */
export type SchemaResponse =
  | {
      readonly ok: true
      /** The export that is the schema. */
      readonly name: string
      readonly info: SchemaInfo
      readonly files: readonly string[]
      /** The TypeScript of the module, when the file itself is SQL. */
      readonly code?: string
    }
  | { readonly ok: false; readonly message: string; readonly files: readonly string[] }

const WORKER = import.meta.url.endsWith(".ts") ? "./schema-worker.ts" : "./schema-worker.mjs"

/**
 * Evaluates the schema module in a thread of its own. Node keeps every module it has loaded, so in
 * the main thread a changed schema would keep its old value.
 */
export function loadSchema(request: SchemaRequest): Promise<SchemaResponse> {
  return new Promise((resolve) => {
    // The schema may print: standard output belongs to the protocol.
    const worker = new Worker(new URL(WORKER, import.meta.url), {
      workerData: request,
      // The process may have been started with a preload that has no business in here.
      execArgv: [],
      stdout: true,
      stderr: true,
    })
    const settle = (response: SchemaResponse): void => {
      resolve(response)
      void worker.terminate()
    }
    const fail = (message: string): void =>
      settle({ ok: false, message: `${request.file}: ${message}`, files: [request.file] })
    worker.once("message", (response: unknown) => settle(response as SchemaResponse))
    worker.once("error", (error: unknown) =>
      fail(error instanceof Error ? error.message : String(error)),
    )
    worker.once("exit", () => fail("the module ended the process that loads it"))
  })
}
