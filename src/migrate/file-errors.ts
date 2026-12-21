import { SumakError } from "../errors.ts"

/**
 * A migration file, `sumak.sum` or a snapshot cannot be read: a bad name, header or version.
 *
 * ```ts
 * import { MigrationFileError, splitMigrationSql } from "sumak/migrate"
 *
 * try {
 *   splitMigrationSql("-- sumak:transactions none\n")
 * } catch (error) {
 *   if (error instanceof MigrationFileError) console.error(error.message)
 * }
 * ```
 */
export class MigrationFileError extends SumakError {
  readonly code = "SUMAK_MIGRATE_FILE"
  /** The file; absent when the text had no name. */
  readonly file?: string
  constructor(reason: string, file?: string, options?: { readonly cause?: unknown }) {
    super(file === undefined ? reason : `${file}: ${reason}`, options)
    this.name = "MigrationFileError"
    if (file !== undefined) this.file = file
  }
}

/**
 * A migration file is not the one that was applied, or not the one `sumak.sum` was written for.
 *
 * ```ts
 * import { createMigrator, MigrationChecksumError } from "sumak/migrate"
 *
 * const migrator = createMigrator(db, { files: [] })
 * for (const { id, error } of await migrator.check()) {
 *   if (error instanceof MigrationChecksumError) console.error(id, error.file)
 * }
 * ```
 */
export class MigrationChecksumError extends SumakError {
  readonly code = "SUMAK_MIGRATE_CHECKSUM"
  readonly file: string
  constructor(file: string, reason: string) {
    super(`checksum mismatch: ${file} ${reason}`)
    this.name = "MigrationChecksumError"
    this.file = file
  }
}

/**
 * The files and the history do not fit together: an applied file is gone, a file is older than one
 * that was applied, a file stopped half way, or two files follow the same one.
 *
 * ```ts
 * import { createMigrator, MigrationHistoryError } from "sumak/migrate"
 *
 * try {
 *   await createMigrator(db, { files: [] }).up()
 * } catch (error) {
 *   if (error instanceof MigrationHistoryError) console.error(error.message)
 *   throw error
 * }
 * ```
 */
export class MigrationHistoryError extends SumakError {
  readonly code = "SUMAK_MIGRATE_HISTORY"
  constructor(message: string) {
    super(message)
    this.name = "MigrationHistoryError"
  }
}
