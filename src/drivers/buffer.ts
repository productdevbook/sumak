/** The same bytes as a Node `Buffer`: mysql2 and mssql take a plain `Uint8Array` for something else. */
export function bufferOf(bytes: Uint8Array): Uint8Array {
  const node = (
    globalThis as {
      Buffer?: { from(buffer: ArrayBufferLike, offset: number, length: number): Uint8Array }
    }
  ).Buffer
  return node === undefined ? bytes : node.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}
