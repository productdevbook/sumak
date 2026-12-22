import { runSequence } from "../driver/batch.ts"
import { assertBatches, assertTimeouts } from "../driver/capabilities.ts"
import { runCopy } from "../driver/execute.ts"
import { assertTimeout, startLimit } from "../driver/limit.ts"
import { StatementInfo, assertLabel, describeStatement } from "../driver/statement.ts"
import { abortError, withSignal } from "../driver/types.ts"
import type { RunOptions } from "../driver/types.ts"
import { InvalidArgumentError, InvalidConfigError, InvalidQueryError } from "../errors.ts"
import { printCopy } from "../printer/copy-statement.ts"
import { plainInsert } from "./batch-item.ts"
import type { CopyCore, CopyHost } from "./copy-rows.ts"
import { insertChunks } from "./insert-many.ts"
import { insertInto } from "./insert.ts"
import type { WriteContext } from "./write.ts"

/**
 * What `db.copyInto()` resolves to: how many rows it wrote, and whether they went through `COPY`
 * or through INSERT statements.
 *
 * ```ts
 * import type { CopyResult } from "sumak"
 *
 * export const report = ({ rows, method }: CopyResult): string => `${rows} rows by ${method}`
 * ```
 */
export interface CopyResult {
  readonly rows: number
  readonly method: "copy" | "insert"
}

const CORE: CopyCore = {
  InvalidArgumentError,
  InvalidQueryError,
  StatementInfo,
  abortError,
  describeStatement,
  insertChunks,
  plainInsert,
  printCopy,
  runCopy,
  runSequence,
  withSignal,
}

function notLoaded(cause: unknown): never {
  throw Object.assign(
    new InvalidConfigError(
      "db.copyInto() could not load its code, which a bundler that splits the code writes to a file of its own; deploy every file of the bundle. No row was read.",
    ),
    { cause },
  )
}

export async function copyInto(
  ctx: WriteContext,
  table: string,
  rows: unknown,
  options: RunOptions,
  host: CopyHost,
): Promise<CopyResult> {
  const { driver } = host
  const { signal: given, timeoutMs, label } = options
  const byCopy = ctx.dialect.name === "pg" && driver.capabilities.copy && driver.copy !== undefined
  if (!byCopy) assertBatches(driver)
  assertTimeout(timeoutMs)
  if (timeoutMs) assertTimeouts(driver)
  if (label !== undefined) assertLabel(label)
  const limit = startLimit({
    signal: given,
    timeoutMs: timeoutMs ?? 0,
    label,
    scope: "transaction",
  })
  const { signal } = limit
  const insert = insertInto<Record<string, unknown>, string, "pg">(ctx, table)
  try {
    const { writeRows } = await import("./copy-rows.ts").catch(notLoaded)
    const written = await writeRows(
      {
        ctx,
        core: CORE,
        host,
        options: {
          ...(label === undefined ? {} : { label }),
          ...(signal === undefined ? {} : { signal }),
        },
        build: (list) => insert.values(list as never).build(),
      },
      rows,
      byCopy,
    )
    return { rows: written, method: byCopy ? "copy" : "insert" }
  } finally {
    limit.dispose()
  }
}
