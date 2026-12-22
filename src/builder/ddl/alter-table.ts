import type {
  AlterColumnSet,
  AlterTableAction,
  AlterTableNode,
  ColumnDefinitionNode,
  Deferrable,
  ForeignKeyAction,
  ForeignKeyConstraintNode,
  PrimaryKeyConstraintNode,
  UniqueConstraintNode,
} from "../../ast/ddl-nodes.ts"
import type { TableRefNode } from "../../ast/nodes.ts"
import { partitionBoundNode } from "../../schema/partitions.ts"
import type { PartitionDef } from "../../schema/table.ts"
import { ColumnDefBuilder } from "./create-table.ts"

/** @experimental */
export class AlterTableBuilder {
  private readonly node: AlterTableNode

  constructor(table: string, schema?: string) {
    const ref: TableRefNode = { type: "table_ref", name: table, schema }
    this.node = { type: "alter_table", table: ref, actions: [] }
  }

  private withAction(action: AlterTableAction): AlterTableBuilder {
    const next = new AlterTableBuilder(this.node.table.name, this.node.table.schema)
    return Object.assign(next, {
      node: { ...this.node, actions: [...this.node.actions, action] },
    }) as AlterTableBuilder
  }

  addColumn(
    name: string,
    dataType: string,
    build?: (col: ColumnDefBuilder) => ColumnDefBuilder,
  ): AlterTableBuilder {
    let colBuilder = new ColumnDefBuilder(name, dataType)
    if (build) {
      colBuilder = build(colBuilder)
    }
    const colDef = colBuilder._build()
    return this.withAction({ kind: "add_column", column: colDef })
  }

  dropColumn(name: string): AlterTableBuilder {
    return this.withAction({ kind: "drop_column", column: name })
  }

  renameColumn(from: string, to: string): AlterTableBuilder {
    return this.withAction({ kind: "rename_column", from, to })
  }

  renameTo(newName: string): AlterTableBuilder {
    return this.withAction({ kind: "rename_table", to: newName })
  }

  alterColumn(
    column: string,
    set: AlterColumnSet,
    definition?: ColumnDefinitionNode,
  ): AlterTableBuilder {
    return this.withAction(
      definition
        ? { kind: "alter_column", column, set, definition }
        : { kind: "alter_column", column, set },
    )
  }

  addPrimaryKeyConstraint(name: string | undefined, columns: string[]): AlterTableBuilder {
    const constraint: PrimaryKeyConstraintNode = {
      type: "pk_constraint",
      name,
      columns,
    }
    return this.withAction({ kind: "add_constraint", constraint })
  }

  addUniqueConstraint(
    name: string | undefined,
    columns: string[],
    opts?: { deferrable?: Deferrable },
  ): AlterTableBuilder {
    const constraint: UniqueConstraintNode = {
      type: "unique_constraint",
      name,
      columns,
      ...(opts?.deferrable === undefined ? {} : { deferrable: opts.deferrable }),
    }
    return this.withAction({ kind: "add_constraint", constraint })
  }

  addForeignKeyConstraint(
    name: string | undefined,
    columns: string[],
    refTable: string,
    refColumns: string[],
    build?: (fk: ForeignKeyConstraintBuilder) => ForeignKeyConstraintBuilder,
  ): AlterTableBuilder {
    let constraint: ForeignKeyConstraintNode = {
      type: "fk_constraint",
      name,
      columns,
      references: { table: refTable, columns: refColumns },
    }
    if (build) {
      const builder = build(new ForeignKeyConstraintBuilder(constraint))
      constraint = builder.build()
    }
    return this.withAction({ kind: "add_constraint", constraint })
  }

  dropConstraint(name: string): AlterTableBuilder {
    return this.withAction({ kind: "drop_constraint", name })
  }

  /**
   * PostgreSQL `VALIDATE CONSTRAINT`: checks the rows a `NOT VALID` constraint has not checked,
   * while writes to the table go on.
   *
   * ```ts
   * import { ddl } from "sumak/ddl"
   *
   * ddl(db).alterTable("posts").validateConstraint("posts_author_id_fkey").build()
   * ```
   */
  validateConstraint(name: string): AlterTableBuilder {
    return this.withAction({ kind: "validate_constraint", name })
  }

  /**
   * PostgreSQL `ALTER CONSTRAINT`: changes when a foreign key is checked, without reading a row.
   * `false` is `NOT DEFERRABLE`.
   *
   * ```ts
   * import { ddl } from "sumak/ddl"
   *
   * ddl(db)
   *   .alterTable("nodes")
   *   .alterConstraint("nodes_parent_id_fkey", { deferrable: { initiallyDeferred: true } })
   *   .build()
   * // ALTER TABLE "nodes" ALTER CONSTRAINT "nodes_parent_id_fkey" DEFERRABLE INITIALLY DEFERRED
   * ```
   */
  alterConstraint(name: string, set: { readonly deferrable: Deferrable }): AlterTableBuilder {
    return this.withAction({ kind: "alter_constraint", name, deferrable: set.deferrable })
  }

  /**
   * `ENABLE ROW LEVEL SECURITY` — PG only. Turns the per-row policy
   * machinery on for this table; without any policies, non-owner roles
   * see and write zero rows.
   */
  enableRowLevelSecurity(): AlterTableBuilder {
    return this.withAction({ kind: "set_rls", mode: "enable" })
  }

  /**
   * `DISABLE ROW LEVEL SECURITY` — PG only. Turns RLS off and reverts
   * the table to plain unrestricted access (subject to GRANTs).
   */
  disableRowLevelSecurity(): AlterTableBuilder {
    return this.withAction({ kind: "set_rls", mode: "disable" })
  }

  /**
   * `FORCE ROW LEVEL SECURITY` — PG only. Forces RLS to apply even
   * to the table owner. Default PG behaviour is owner-bypass; this
   * flag closes the gap (useful for "even the migration role
   * doesn't get to read your tenant data" guarantees).
   */
  forceRowLevelSecurity(): AlterTableBuilder {
    return this.withAction({ kind: "set_rls", mode: "force" })
  }

  /**
   * `NO FORCE ROW LEVEL SECURITY` — PG only. Reverts the force flag;
   * RLS goes back to owner-bypass.
   */
  noForceRowLevelSecurity(): AlterTableBuilder {
    return this.withAction({ kind: "set_rls", mode: "no_force" })
  }

  /** Makes a table that exists a partition; PostgreSQL checks its rows. */
  attachPartition(name: string, partition: PartitionDef, schema?: string): AlterTableBuilder {
    return this.withAction({
      kind: "attach_partition",
      partition: { type: "table_ref", name, schema },
      bound: partitionBoundNode(partition),
    })
  }

  /** Takes a partition off; it stays as a table of its own. PostgreSQL only. */
  detachPartition(name: string, schema?: string): AlterTableBuilder {
    return this.withAction({
      kind: "detach_partition",
      partition: { type: "table_ref", name, schema },
    })
  }

  build(): AlterTableNode {
    return { ...this.node, actions: [...this.node.actions] }
  }
}

export class ForeignKeyConstraintBuilder {
  private readonly node: ForeignKeyConstraintNode

  constructor(node: ForeignKeyConstraintNode) {
    this.node = node
  }

  onDelete(action: ForeignKeyAction): ForeignKeyConstraintBuilder {
    return new ForeignKeyConstraintBuilder({
      ...this.node,
      references: { ...this.node.references, onDelete: action },
    })
  }

  onUpdate(action: ForeignKeyAction): ForeignKeyConstraintBuilder {
    return new ForeignKeyConstraintBuilder({
      ...this.node,
      references: { ...this.node.references, onUpdate: action },
    })
  }

  /** `DEFERRABLE`, on PostgreSQL and SQLite; `initiallyDeferred` checks the key at commit. */
  deferrable(options: { readonly initiallyDeferred?: boolean } = {}): ForeignKeyConstraintBuilder {
    return new ForeignKeyConstraintBuilder({ ...this.node, deferrable: options })
  }

  build(): ForeignKeyConstraintNode {
    return { ...this.node, references: { ...this.node.references } }
  }
}

export function alterTable(table: string, schema?: string): AlterTableBuilder {
  return new AlterTableBuilder(table, schema)
}
