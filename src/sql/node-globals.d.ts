// The Node modules the SQL file mapper uses, declared as narrowly as src/cli/node-globals.d.ts does.

declare module "node:worker_threads" {
  export class Worker {
    constructor(url: URL, options?: { workerData?: unknown; stdout?: boolean; stderr?: boolean })
    once(event: string, listener: (value: unknown) => void): this
    terminate(): Promise<number>
  }
  export const workerData: unknown
  export const parentPort: { postMessage(message: unknown): void } | null
}

declare module "node:module" {
  export function registerHooks(hooks: {
    resolve?: (
      specifier: string,
      context: unknown,
      next: (specifier: string, context: unknown) => unknown,
    ) => unknown
    load?: (
      url: string,
      context: unknown,
      next: (url: string, context: unknown) => unknown,
    ) => unknown
  }): unknown
  export function stripTypeScriptTypes(code: string): string
  export function createRequire(path: string): { resolve(specifier: string): string }
}

declare module "node:url" {
  export function fileURLToPath(url: string): string
}

declare module "node:path" {
  export function dirname(path: string): string
  export function relative(from: string, to: string): string
}

declare module "node:crypto" {
  export function createHash(algorithm: string): {
    update(data: string): { digest(encoding: "hex"): string }
  }
}
