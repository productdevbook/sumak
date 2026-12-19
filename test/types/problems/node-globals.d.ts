declare module "node:child_process" {
  export function execFileSync(file: string, args: readonly string[]): unknown
}

declare module "node:fs" {
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
}
