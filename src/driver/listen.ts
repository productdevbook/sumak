import { InvalidArgumentError, ConnectionClosedError } from "../errors.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { echo } from "../utils/quote.ts"
import { assertListens } from "./capabilities.ts"
import { assertOpen, beforeClose, CLOSED } from "./close.ts"
import type { RunContext } from "./execute.ts"
import { abortError, withSignal } from "./types.ts"
import type { Driver } from "./types.ts"
import { wrapDriverError } from "./wrap-error.ts"

/**
 * One `NOTIFY` as {@link ChannelListener} hands it over.
 *
 * ```ts
 * import type { ChannelMessage } from "sumak"
 *
 * const idOf = ({ payload }: ChannelMessage): number => Number(payload)
 * ```
 */
export interface ChannelMessage {
  readonly channel: string
  /** The payload; `""` for a `NOTIFY` without one. */
  readonly payload: string
}

interface Ended {
  readonly error?: unknown
  /** The connection was lost: what arrived before is still read. */
  readonly lost?: true
}

const ignore = (): void => {}

/**
 * What `db.listen()` resolves: the messages of one channel, in the order they were committed. Read
 * it once, with `for await`. Messages that arrive between two reads wait in memory.
 *
 * It holds a connection until the loop is left, `close()` is called or `await using` ends. When the
 * connection is lost, the messages that had arrived are read first and the loop then throws a
 * `DbError` of kind `"connection"`: what was sent meanwhile is gone, so read the tables again before
 * you listen again.
 *
 * ```ts
 * import type { ChannelListener } from "sumak"
 *
 * async function firstOf(listener: ChannelListener): Promise<string | undefined> {
 *   for await (const { payload } of listener) return payload
 *   return undefined
 * }
 * ```
 */
export class ChannelListener {
  readonly channel: string
  readonly #queue: ChannelMessage[] = []
  readonly #messages = this.#read()
  #ended: Ended | undefined
  #wake = ignore
  #release: (() => Promise<void>) | undefined
  #released: Promise<void> = Promise.resolve()

  /** @internal Use `db.listen()`. */
  constructor(channel: string) {
    this.channel = channel
  }

  /** @internal Use `db.listen()`. */
  static async open(
    driver: Driver,
    channel: string,
    signal: AbortSignal | undefined,
    context: RunContext,
  ): Promise<ChannelListener> {
    if (typeof channel !== "string" || channel === "") {
      throw new InvalidArgumentError(`listen() needs the name of a channel, got ${echo(channel)}.`)
    }
    const sql = `LISTEN ${quoteIdentifier(channel, "pg")}`
    assertListens(driver)
    if (signal?.aborted) throw abortError(signal)
    const failure = (cause: unknown) =>
      wrapDriverError(cause, { driver, context, sql, params: [], signal: undefined })
    const listener = new ChannelListener(channel)
    const opening = driver.listen(channel, {
      ...(signal === undefined ? {} : { signal }),
      onMessage: (payload) => {
        if (listener.#ended) return
        listener.#queue.push({ channel, payload })
        listener.#wake()
      },
      onLost: (error) => void listener.#end({ error: failure(error), lost: true }),
    })
    try {
      const stop = await withSignal(signal, opening)
      assertOpen(driver)
      listener.#attach(driver, signal, stop)
    } catch (error) {
      opening.then((stop) => stop()).catch(ignore)
      throw failure(error)
    }
    return listener
  }

  #attach(driver: Driver, signal: AbortSignal | undefined, stop: () => Promise<void>): void {
    const abort = (): void => void this.#end({ error: abortError(signal!) })
    const forget = beforeClose(driver, () =>
      this.#end({ error: new ConnectionClosedError(CLOSED) }),
    )
    signal?.addEventListener("abort", abort, { once: true })
    this.#release = async () => {
      forget()
      signal?.removeEventListener("abort", abort)
      try {
        await stop()
      } catch {
        // A connection that cannot be told to stop is gone, and the subscription with it.
      }
    }
    if (this.#ended) void this.#release()
  }

  #end(ended: Ended): Promise<void> {
    if (this.#ended) return this.#released
    this.#ended = ended
    if (!ended.lost) this.#queue.length = 0
    this.#wake()
    const released = this.#release?.() ?? Promise.resolve()
    // After an error the reader does not wait: the client may answer only once the server is back.
    if (!("error" in ended)) this.#released = released
    return released
  }

  async *#read(): AsyncGenerator<ChannelMessage, void, undefined> {
    try {
      for (;;) {
        const message = this.#queue.shift()
        if (message) yield message
        else if (!this.#ended) {
          await new Promise<void>((resolve) => {
            this.#wake = resolve
          })
        } else if ("error" in this.#ended) throw this.#ended.error
        else return
      }
    } finally {
      await this.#end({})
    }
  }

  /** The messages from here on. Leaving the loop closes the listener. */
  [Symbol.asyncIterator](): AsyncGenerator<ChannelMessage, void, undefined> {
    return this.#messages
  }

  /** Stops listening and frees the connection. A loop that waits for a message ends. */
  close(): Promise<void> {
    return this.#end({})
  }

  /** `await using listener = await db.listen(...)` calls `close()` at the end of the block. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }
}
