import type { SelectRow } from "../schema/types.ts"
import type { SQLDialect } from "../types.ts"
import type { DeleteBuilder } from "./delete.ts"
import { deleteFrom } from "./delete.ts"
import type { Needs } from "./gate.ts"
import type { InsertBuilder } from "./insert.ts"
import { insertInto } from "./insert.ts"
import type { MergeTarget } from "./merge.ts"
import { mergeInto } from "./merge.ts"
import type { TableAlias } from "./select.ts"
import type { SoftDeleteBuilder } from "./soft-delete.ts"
import { softDeleteOf } from "./soft-delete.ts"
import type { UpdateBuilder } from "./update.ts"
import { update } from "./update.ts"
import type { WriteContext } from "./write.ts"

/** The entry point of every write: `DB` is the table map, `Dia` the dialect the statements print for. */
export class WriteRoot<DB, Dia extends SQLDialect> {
  readonly #ctx: WriteContext

  constructor(ctx: WriteContext) {
    this.#ctx = ctx
  }

  insertInto<T extends keyof DB & string>(table: T): InsertBuilder<DB, T, Dia> {
    return insertInto<DB, T, Dia>(this.#ctx, table)
  }

  update<T extends keyof DB & string>(
    table: T,
  ): UpdateBuilder<DB, T, { [K in TableAlias<T>]: SelectRow<DB, T> }, Dia> {
    return update<DB, T, Dia>(this.#ctx, table)
  }

  deleteFrom<T extends keyof DB & string>(
    table: T,
  ): DeleteBuilder<DB, T, { [K in TableAlias<T>]: SelectRow<DB, T> }, Dia> {
    return deleteFrom<DB, T, Dia>(this.#ctx, table)
  }

  mergeInto<T extends keyof DB & string>(
    this: Needs<Dia, "MERGE_STATEMENT", "MERGE">,
    table: T,
  ): MergeTarget<DB, T, Dia>
  mergeInto(this: unknown, table: string): unknown {
    return mergeInto<DB, keyof DB & string, Dia>(
      (this as WriteRoot<DB, Dia>).#ctx,
      table as keyof DB & string,
    )
  }

  softDelete<T extends keyof DB & string>(table: T): SoftDeleteBuilder<DB, T, Dia> {
    return softDeleteOf<DB, T, Dia>(this.#ctx, table, "delete")
  }

  restore<T extends keyof DB & string>(table: T): SoftDeleteBuilder<DB, T, Dia> {
    return softDeleteOf<DB, T, Dia>(this.#ctx, table, "restore")
  }
}

export function writeRoot<DB, Dia extends SQLDialect>(ctx: WriteContext): WriteRoot<DB, Dia> {
  return new WriteRoot<DB, Dia>(ctx)
}
