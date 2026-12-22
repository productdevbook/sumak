// Ambient declarations for the Node globals the CLI reaches for.
// Kept narrow on purpose — @types/node would bring the kitchen sink.
// If you need more surface, add it here explicitly rather than pulling
// the whole types package.

declare const process: {
  readonly argv: readonly string[]
  readonly version: string
  readonly execPath: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: () => string
  readonly pid: number
  readonly stdin: {
    readonly isTTY?: boolean
    on(event: string, listener: (chunk: Uint8Array) => void): unknown
  }
  readonly stdout: { write(chunk: string, callback?: () => void): boolean }
  readonly stderr: { write(chunk: string): boolean; readonly isTTY?: boolean }
  readonly hrtime: { bigint(): bigint }
  exitCode?: number
  exit(code?: number): never
}

declare module "node:path" {
  export function resolve(...segments: string[]): string
}

declare module "node:fs/promises" {
  export function access(path: string): Promise<void>
  export function lstat(path: string): Promise<unknown>
  export function writeFile(
    path: string,
    data: string,
    options?: string | { readonly encoding?: string; readonly flag?: string },
  ): Promise<void>
  export function readFile(path: string | URL, encoding: string): Promise<string>
  export function readdir(path: string): Promise<string[]>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): Promise<void>
}

declare module "node:url" {
  export function pathToFileURL(path: string): URL
}

declare module "node:readline" {
  export function createInterface(options: { input: unknown; output: unknown }): {
    question(query: string, callback: (answer: string) => void): void
    once(event: "close", listener: () => void): void
    close(): void
  }
}

declare module "node:path" {
  export function join(...segments: string[]): string
}

declare module "node:os" {
  export function tmpdir(): string
}

declare module "node:fs" {
  export function readFileSync(path: string, encoding: string): string
  export function writeFileSync(path: string, data: string): void
  export function readdirSync(path: string): string[]
  export function statSync(path: string): { isDirectory(): boolean; readonly mtimeMs: number }
  export function existsSync(path: string): boolean
  export function mkdirSync(path: string, options?: { recursive?: boolean }): unknown
  export function renameSync(from: string, to: string): void
  export function rmSync(path: string): void
}

declare module "node:perf_hooks" {
  export const performance: { now(): number }
}

declare const Buffer: {
  from(data: Uint8Array | string, encoding?: string): { toString(encoding?: string): string }
}
