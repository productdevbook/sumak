import { frame, MessageReader } from "./framing.ts"
import { SqlMapper } from "./server.ts"
import type { MapperRequest } from "./server.ts"

interface Message extends MapperRequest {
  readonly id?: number | string
}

const INTERNAL_ERROR = -32603

const mapper = new SqlMapper()
const reader = new MessageReader()
let last: Promise<void> = Promise.resolve()

async function answer(message: Message): Promise<void> {
  if (message.id === undefined) return
  const { id } = message
  try {
    const result = await mapper.handle(message)
    process.stdout.write(frame({ jsonrpc: "2.0", id, result }))
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    process.stdout.write(
      frame({ jsonrpc: "2.0", id, error: { code: INTERNAL_ERROR, message: text } }),
    )
  }
}

process.stdin.on("data", (chunk: Uint8Array) => {
  for (const message of reader.push(chunk)) {
    last = last.then(() => answer(message as Message))
  }
})
process.stdin.on("end", () => process.exit(0))
