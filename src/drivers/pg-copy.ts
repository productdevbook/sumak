/**
 * The part of the stream `from()` of `pg-copy-streams` returns that sumak uses.
 *
 * ```ts
 * import type { PgCopyStream } from "sumak/drivers/pg"
 *
 * export const rowsOf = (stream: PgCopyStream): number => stream.rowCount
 * ```
 */
export interface PgCopyStream {
  readonly rowCount: number
  write(chunk: string, callback: () => void): unknown
  end(): unknown
  destroy(error?: Error): unknown
  on(event: "error", listener: (error: Error) => void): unknown
  on(event: "finish", listener: () => void): unknown
}

/** `from` of `pg-copy-streams`. */
export type PgCopyFrom = (sql: string) => PgCopyStream

const ignore = (): void => {}

const asError = (reason: unknown): Error =>
  reason instanceof Error ? reason : new Error(String(reason))

/**
 * Writes `chunks` to `stream`, asking for one only when the one before it is on its way. `done`
 * settles when the server has answered, also after a failure; `stop` gives the load up.
 */
export function writeCopy(
  stream: PgCopyStream,
  chunks: AsyncIterable<string>,
): { readonly done: Promise<number>; stop(reason: unknown): void } {
  let failed = false
  let stopped = false
  let ended = false
  const gone = new Promise<never>((_, reject) => {
    stream.on("error", (error) => {
      failed = true
      reject(error)
    })
  })
  gone.catch(ignore)
  const finished = new Promise<void>((resolve) => {
    stream.on("finish", () => resolve())
  })
  // The stream has let go of its connection once the server refused the load: destroying it then,
  // or once it has ended, would write to nothing.
  const fail = (reason: unknown): void => {
    if (failed || stopped || ended) return
    stopped = true
    stream.destroy(asError(reason))
  }
  const load = async (): Promise<number> => {
    const source = chunks[Symbol.asyncIterator]()
    let pulling = false
    try {
      for (;;) {
        pulling = true
        const next = await Promise.race([source.next(), gone])
        pulling = false
        if (stopped) await gone
        if (next.done) break
        await Promise.race([
          new Promise<void>((wrote) => stream.write(next.value, () => wrote())),
          gone,
        ])
        if (stopped) await gone
      }
      ended = true
      stream.end()
      await Promise.race([finished, gone])
      return stream.rowCount
    } catch (error) {
      fail(error)
      if (stopped) await gone.catch(ignore)
      const closing = source.return?.()
      if (pulling) closing?.catch(ignore)
      else await closing
      throw error
    }
  }
  return { done: load(), stop: fail }
}
