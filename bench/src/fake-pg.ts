import { EventEmitter } from "node:events"

import pg from "pg"

type Parser = (value: string) => unknown

export interface PgTypes {
  getTypeParser(oid: number, format?: string): Parser
}

export interface Field {
  readonly name: string
  readonly dataTypeID: number
  readonly format: "text"
}

interface PgResult {
  rows: unknown[]
  addFields(fields: readonly Field[]): void
  parseRow(values: readonly (string | null)[]): unknown
  addRow(row: unknown): void
  addCommandComplete(message: { text: string }): void
}

interface PgQuery {
  readonly rowMode?: "array"
  readonly types?: PgTypes
}

/** The class node-postgres itself builds a result with, so what it costs is in every measurement. */
const Result = pg.Result as unknown as new (rowMode: string | undefined, types: PgTypes) => PgResult

export interface FakePgOptions {
  readonly fields: readonly Field[]
  /** The rows as the server sends them: text, or null. */
  readonly rows: readonly (readonly (string | null)[])[]
  /** The `types` option of a `pg.Pool`. */
  readonly types?: PgTypes
}

class FakePgClient extends EventEmitter {
  readonly #options: FakePgOptions
  readonly #types: PgTypes

  constructor(options: FakePgOptions) {
    super()
    this.#options = options
    this.#types = options.types ?? (pg.types as unknown as PgTypes)
  }

  getTypeParser(oid: number, format?: string): Parser {
    return this.#types.getTypeParser(oid, format)
  }

  async query(query: string | PgQuery): Promise<PgResult> {
    const { rowMode, types } = typeof query === "string" ? ({} as PgQuery) : query
    const { fields, rows } = this.#options
    const result = new Result(rowMode, types ?? this.#types)
    result.addFields(fields)
    for (const row of rows) result.addRow(result.parseRow(row))
    result.addCommandComplete({ text: `SELECT ${rows.length}` })
    return result
  }

  release(): void {}
}

/** A `pg.Pool` of one client that answers every query with the same rows and opens no socket. */
export class FakePgPool {
  readonly Client = FakePgClient
  readonly #client: FakePgClient

  readonly options: FakePgOptions

  constructor(options: FakePgOptions) {
    this.options = options
    this.#client = new FakePgClient(options)
  }

  async connect(): Promise<FakePgClient> {
    return this.#client
  }

  async query(query: string | PgQuery): Promise<PgResult> {
    const client = await this.connect()
    try {
      return await client.query(query)
    } finally {
      client.release()
    }
  }

  async end(): Promise<void> {}
}
