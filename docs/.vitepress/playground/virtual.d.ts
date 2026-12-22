declare module "virtual:sumak-playground/library" {
  /** The declarations of TypeScript and sumak, by path. */
  const library: Readonly<Record<string, string>>
  export default library
}

declare module "virtual:sumak-playground/runtime" {
  /** sandbox.worker.ts and sumak as one script. */
  const runtime: string
  export default runtime
}
