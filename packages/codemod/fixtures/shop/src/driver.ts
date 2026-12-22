import type { Driver } from "sumak"

export interface Client {
  rows(sql: string, params: readonly unknown[]): Promise<Record<string, unknown>[]>
  run(sql: string, params: readonly unknown[]): Promise<number>
}

export const client: Client = {
  rows: async () => [],
  run: async () => 0,
}

export function clientDriver(target: Client): Driver {
  return {
    query: (sql, params) => target.rows(sql, params),
    execute: async (sql, params) => ({ affected: await target.run(sql, params) }),
  }
}
