import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"
import type { Port } from "node:worker_threads"

import { InvalidConfigError } from "../errors.ts"

export interface ModuleRequest {
  readonly path: string
  readonly port: Port
  /** Set to 1 when the answer is on the port. */
  readonly done: Int32Array
}

export type ModuleResponse = { readonly code: string } | { readonly message: string }

const WORKER = import.meta.url.endsWith(".ts")
  ? "./schema-module-worker.ts"
  : "./schema-module-worker.mjs"
const LIMIT_MILLISECONDS = 60_000

/**
 * The JavaScript of a schema.sql, made in another thread while this one waits: an import can only
 * be linked when the names the module exports are known.
 */
export function schemaModuleSync(path: string): string {
  const { port1, port2 } = new MessageChannel()
  const done = new Int32Array(new SharedArrayBuffer(4))
  const request: ModuleRequest = { path, port: port2, done }
  const worker = new Worker(new URL(WORKER, import.meta.url), {
    workerData: request,
    transferList: [port2],
    execArgv: [],
  })
  Atomics.wait(done, 0, 0, LIMIT_MILLISECONDS)
  const answer = receiveMessageOnPort(port1)?.message as ModuleResponse | undefined
  port1.close()
  void worker.terminate()
  if (answer === undefined) throw new InvalidConfigError(`${path}: nothing read it in a minute`)
  if ("message" in answer) throw new InvalidConfigError(answer.message)
  return answer.code
}
