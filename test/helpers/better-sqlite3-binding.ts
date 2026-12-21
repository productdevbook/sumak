import { createRequire } from "node:module"

const binding = (process as unknown as { env: Record<string, string | undefined> }).env
  .SUMAK_SQLITE_BINDING

const Database = createRequire(import.meta.url)("better-sqlite3") as new (
  file?: string,
  options?: object,
) => object

/** better-sqlite3 on the addon SUMAK_SQLITE_BINDING names. */
export default class extends Database {
  constructor(file?: string, options: object = {}) {
    super(file, { nativeBinding: binding, ...options })
  }
}
