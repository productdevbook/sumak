const HEADER_END = "\r\n\r\n"

function joined(a: Uint8Array, b: Uint8Array): Uint8Array {
  const all = new Uint8Array(a.length + b.length)
  all.set(a)
  all.set(b, a.length)
  return all
}

/** One JSON-RPC message with its `Content-Length` header. */
export function frame(message: unknown): string {
  const body = JSON.stringify(message)
  return `Content-Length: ${new TextEncoder().encode(body).length}${HEADER_END}${body}`
}

/** Cuts a byte stream into the messages in it. */
export class MessageReader {
  #pending: Uint8Array = new Uint8Array(0)

  push(chunk: Uint8Array): unknown[] {
    this.#pending = joined(this.#pending, chunk)
    const messages: unknown[] = []
    for (;;) {
      const next = this.#next()
      if (next === undefined) return messages
      messages.push(next)
    }
  }

  #next(): unknown {
    const bytes = this.#pending
    const text = new TextDecoder("latin1").decode(bytes.subarray(0, 1024))
    const end = text.indexOf(HEADER_END)
    if (end === -1) return undefined
    const length = Number(/content-length: *(\d+)/i.exec(text.slice(0, end))?.[1])
    const start = end + HEADER_END.length
    if (bytes.length < start + length) return undefined
    this.#pending = bytes.slice(start + length)
    return JSON.parse(new TextDecoder().decode(bytes.subarray(start, start + length)))
  }
}
