import type { Lease } from "../driver/lease.ts"
import type { Row } from "../driver/types.ts"
import { abortError, withSignal } from "../driver/types.ts"

interface RowSource extends AsyncIterable<Row> {
  on(event: "error", listener: (error: unknown) => void): unknown
  destroy(error?: unknown): unknown
}

interface QueryCommand {
  on(event: string, listener: (value: unknown) => void): unknown
  stream(options: { highWaterMark: number }): RowSource
}

/** The callback-style connection inside a `mysql2/promise` one; only it can stream. */
export interface CoreConnection<Options> {
  query(options: Options): QueryCommand
  on(event: "error", listener: (error: unknown) => void): unknown
  removeListener(event: "error", listener: (error: unknown) => void): unknown
  /** The socket. */
  readonly stream?: { destroy?(): unknown }
}

const ignore = (): void => {}

/**
 * Sends `query` and yields its rows, holding at most about `batchSize` of them: the connection is
 * paused while the consumer is behind.
 */
export async function* readRows<Options>(args: {
  core: CoreConnection<Options>
  query: Options
  sql: string
  batchSize: number
  signal: AbortSignal | undefined
  on: Lease
  /** Prepares one row, given the column metadata. */
  read: (fields: unknown) => (row: Row) => Row
  /** Stops the statement on the server; without it the rows left are read and dropped. */
  stop: ((sent: Promise<unknown>) => void) | undefined
  /** The connection was taken for this stream alone and may be thrown away. */
  own: boolean
}): AsyncGenerator<Row> {
  const { core, query, sql, batchSize, signal, on, read, stop, own } = args
  const command = core.query(query)
  const source = command.stream({ highWaterMark: batchSize })
  source.on("error", ignore)
  let prepare: ((row: Row) => Row) | undefined
  command.on("fields", (fields) => {
    prepare = fields === undefined ? undefined : read(fields)
  })
  let give: () => void = ignore
  const sent = new Promise<void>((resolve, reject) => {
    give = resolve
    command.on("end", () => resolve())
    command.on("error", reject)
    // mysql2 reports a lost connection on the connection alone.
    const lost = (error: unknown): void => {
      reject(error)
      source.destroy(error)
    }
    core.on("error", lost)
    const detach = (): unknown => core.removeListener("error", lost)
    command.on("end", detach)
    command.on("error", detach)
  })
  on.track(sent, sql)

  const abandon = (): Promise<void> => {
    source.destroy()
    if (own && !(signal?.aborted && stop)) {
      on.discard()
      give()
    } else stop?.(sent)
    return on.settled()
  }

  const rows = source[Symbol.asyncIterator]()
  let open = true
  try {
    while (true) {
      let next: IteratorResult<Row>
      try {
        next = await withSignal(signal, rows.next())
      } catch (error) {
        if (!signal?.aborted) open = false
        throw error
      }
      if (next.done) {
        open = false
        return
      }
      if (prepare === undefined) continue
      yield prepare(next.value)
      if (signal?.aborted) throw abortError(signal)
    }
  } finally {
    if (open) {
      const over = abandon()
      if (!signal?.aborted) await over
    }
  }
}
