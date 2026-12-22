import { workerData } from "node:worker_threads"

import { compileSqlFile } from "./preload.ts"
import type { ModuleRequest, ModuleResponse } from "./schema-module.ts"

const { path, port, done } = workerData as ModuleRequest

const response: ModuleResponse = await compileSqlFile(path).then(
  (code) => ({ code }),
  (error: unknown) => ({ message: error instanceof Error ? error.message : String(error) }),
)
port.postMessage(response)
Atomics.store(done, 0, 1)
Atomics.notify(done, 0)
