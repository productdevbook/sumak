import type {
  ColumnCollation,
  ColumnDefinitionNode,
  CreateTableNode,
  Deferrable,
  ForeignKeyAction,
  TableConstraintNode,
} from "../../ast/ddl-nodes.ts"
import type { ExpressionNode, SelectNode, TableRefNode } from "../../ast/nodes.ts"
import { partitionBoundNode, partitionKeyNode } from "../../schema/partitions.ts"
import type { PartitionBy, PartitionDef } from "../../schema/table.ts"

// ── ForeignKeyBuilder ──

export class ForeignKeyBuilder {
  private _onDelete?: ForeignKeyAction
  private _onUpdate?: ForeignKeyAction
  private _deferrable?: Deferrable

  constructor(onDelete?: ForeignKeyAction, onUpdate?: ForeignKeyAction, deferrable?: Deferrable) {
    this._onDelete = onDelete
    this._onUpdate = onUpdate
    this._deferrable = deferrable
  }

  onDelete(action: ForeignKeyAction): ForeignKeyBuilder {
    return new ForeignKeyBuilder(action, this._onUpdate, this._deferrable)
  }

  onUpdate(action: ForeignKeyAction): ForeignKeyBuilder {
    return new ForeignKeyBuilder(this._onDelete, action, this._deferrable)
  }

  /** `DEFERRABLE`, on PostgreSQL and SQLite; `initiallyDeferred` checks the key at commit. */
  deferrable(options: { readonly initiallyDeferred?: boolean } = {}): ForeignKeyBuilder {
    return new ForeignKeyBuilder(this._onDelete, this._onUpdate, options)
  }

  /** @internal */
  _getOnDelete(): ForeignKeyAction | undefined {
    return this._onDelete
  }

  /** @internal */
  _getOnUpdate(): ForeignKeyAction | undefined {
    return this._onUpdate
  }

  /** @internal */
  _getDeferrable(): Deferrable | undefined {
    return this._deferrable
  }
}

// ── ColumnDefBuilder ──

export class ColumnDefBuilder {
  private node: ColumnDefinitionNode

  constructor(name: string, dataType: string) {
    this.node = { type: "column_definition", name, dataType }
  }

  private clone(patch: Partial<ColumnDefinitionNode>): ColumnDefBuilder {
    const builder = new ColumnDefBuilder(this.node.name, this.node.dataType)
    builder.node = { ...this.node, ...patch }
    return builder
  }

  notNull(): ColumnDefBuilder {
    return this.clone({ notNull: true })
  }

  defaultTo(value: ExpressionNode): ColumnDefBuilder {
    return this.clone({ defaultTo: value })
  }

  /** `COLLATE`: one name, or a name for each database. */
  collate(collation: ColumnCollation): ColumnDefBuilder {
    return this.clone({ collation })
  }

  /** `ON UPDATE CURRENT_TIMESTAMP`, on MySQL and MariaDB. */
  onUpdateNow(): ColumnDefBuilder {
    return this.clone({ onUpdateNow: true })
  }

  primaryKey(): ColumnDefBuilder {
    return this.clone({ primaryKey: true })
  }

  /**
   * Mark the column-level constraint as `UNIQUE`. Pass
   * `{ nullsNotDistinct: true }` for PG 15+ `UNIQUE NULLS NOT DISTINCT`
   * — see {@link ColumnDefinitionNode.uniqueNullsNotDistinct}. The flag
   * is only meaningful on PG; MySQL, SQLite, and MSSQL throw
   * `UnsupportedDialectFeatureError` at print time when it is set.
   * `deferrable` is PostgreSQL only as well.
   */
  unique(opts?: { nullsNotDistinct?: boolean; deferrable?: Deferrable }): ColumnDefBuilder {
    return this.clone({
      unique: true,
      ...(opts?.nullsNotDistinct ? { uniqueNullsNotDistinct: true } : {}),
      ...(opts?.deferrable === undefined ? {} : { uniqueDeferrable: opts.deferrable }),
    })
  }

  check(expr: ExpressionNode): ColumnDefBuilder {
    return this.clone({ check: expr })
  }

  autoIncrement(): ColumnDefBuilder {
    return this.clone({ autoIncrement: true })
  }

  references(table: string, column: string): ColumnDefBuilder {
    return this.clone({
      references: {
        table,
        column,
        onDelete: this.node.references?.onDelete,
        onUpdate: this.node.references?.onUpdate,
        deferrable: this.node.references?.deferrable,
      },
    })
  }

  onDelete(action: ForeignKeyAction): ColumnDefBuilder {
    return this.clone({
      references: this.node.references ? { ...this.node.references, onDelete: action } : undefined,
    })
  }

  onUpdate(action: ForeignKeyAction): ColumnDefBuilder {
    return this.clone({
      references: this.node.references ? { ...this.node.references, onUpdate: action } : undefined,
    })
  }

  /** `DEFERRABLE` on the foreign key, on PostgreSQL and SQLite; `initiallyDeferred` checks it at commit. */
  deferrable(options: { readonly initiallyDeferred?: boolean } = {}): ColumnDefBuilder {
    return this.clone({
      references: this.node.references
        ? { ...this.node.references, deferrable: options }
        : undefined,
    })
  }

  generatedAlwaysAs(expr: ExpressionNode): ColumnDefBuilder {
    return this.clone({
      generatedAs: { expression: expr, stored: this.node.generatedAs?.stored },
    })
  }

  stored(): ColumnDefBuilder {
    return this.clone({
      generatedAs: this.node.generatedAs ? { ...this.node.generatedAs, stored: true } : undefined,
    })
  }

  /** @internal */
  _build(): ColumnDefinitionNode {
    return { ...this.node }
  }
}

// ── CreateTableBuilder ──

/** @experimental */
export class CreateTableBuilder {
  private node: CreateTableNode

  constructor(table: string, schema?: string) {
    const tableRef: TableRefNode = { type: "table_ref", name: table, schema }
    this.node = {
      type: "create_table",
      table: tableRef,
      columns: [],
      constraints: [],
    }
  }

  private cloneWith(patch: Partial<CreateTableNode>): CreateTableBuilder {
    const builder = Object.create(CreateTableBuilder.prototype) as CreateTableBuilder
    builder.node = { ...this.node, ...patch }
    return builder
  }

  ifNotExists(): CreateTableBuilder {
    return this.cloneWith({ ifNotExists: true })
  }

  temporary(): CreateTableBuilder {
    return this.cloneWith({ temporary: true })
  }

  addColumn(
    name: string,
    dataType: string,
    build?: (col: ColumnDefBuilder) => ColumnDefBuilder,
  ): CreateTableBuilder {
    let colBuilder = new ColumnDefBuilder(name, dataType)
    if (build) {
      colBuilder = build(colBuilder)
    }
    return this.cloneWith({
      columns: [...this.node.columns, colBuilder._build()],
    })
  }

  addPrimaryKeyConstraint(name: string | undefined, columns: string[]): CreateTableBuilder {
    const constraint: TableConstraintNode = {
      type: "pk_constraint",
      name,
      columns,
    }
    return this.cloneWith({
      constraints: [...this.node.constraints, constraint],
    })
  }

  /**
   * Add a table-level UNIQUE constraint. Pass `{ nullsNotDistinct: true }`
   * in the third arg for PG 15+ `UNIQUE NULLS NOT DISTINCT`; the DDL
   * printer emits `UNIQUE NULLS NOT DISTINCT (cols…)` on PG and throws
   * `UnsupportedDialectFeatureError` on MySQL/SQLite/MSSQL. `deferrable` is PostgreSQL only as well.
   */
  addUniqueConstraint(
    name: string | undefined,
    columns: string[],
    opts?: { nullsNotDistinct?: boolean; deferrable?: Deferrable },
  ): CreateTableBuilder {
    const constraint: TableConstraintNode = {
      type: "unique_constraint",
      name,
      columns,
      ...(opts?.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
      ...(opts?.deferrable === undefined ? {} : { deferrable: opts.deferrable }),
    }
    return this.cloneWith({
      constraints: [...this.node.constraints, constraint],
    })
  }

  addCheckConstraint(name: string | undefined, expression: ExpressionNode): CreateTableBuilder {
    const constraint: TableConstraintNode = {
      type: "check_constraint",
      name,
      expression,
    }
    return this.cloneWith({
      constraints: [...this.node.constraints, constraint],
    })
  }

  addForeignKeyConstraint(
    name: string | undefined,
    columns: string[],
    refTable: string,
    refColumns: string[],
    build?: (fk: ForeignKeyBuilder) => ForeignKeyBuilder,
  ): CreateTableBuilder {
    let fkBuilder = new ForeignKeyBuilder()
    if (build) {
      fkBuilder = build(fkBuilder)
    }
    const constraint: TableConstraintNode = {
      type: "fk_constraint",
      name,
      columns,
      references: {
        table: refTable,
        columns: refColumns,
        onDelete: fkBuilder._getOnDelete(),
        onUpdate: fkBuilder._getOnUpdate(),
      },
      ...(fkBuilder._getDeferrable() === undefined
        ? {}
        : { deferrable: fkBuilder._getDeferrable() }),
    }
    return this.cloneWith({
      constraints: [...this.node.constraints, constraint],
    })
  }

  /** `PARTITION BY RANGE (…)`, `LIST` or `HASH`; PostgreSQL only. */
  partitionBy(by: PartitionBy): CreateTableBuilder {
    return this.cloneWith({ partitionBy: partitionKeyNode(by) })
  }

  /** Makes the table a partition of `table`, whose columns it takes; PostgreSQL only. */
  partitionOf(table: string, partition: PartitionDef, schema?: string): CreateTableBuilder {
    return this.cloneWith({
      partitionOf: {
        table: { type: "table_ref", name: table, schema },
        bound: partitionBoundNode(partition),
      },
    })
  }

  asSelect(query: SelectNode): CreateTableBuilder {
    return this.cloneWith({ asSelect: query })
  }

  build(): CreateTableNode {
    return { ...this.node }
  }
}

// ── Factory ──

export function createTable(table: string, schema?: string): CreateTableBuilder {
  return new CreateTableBuilder(table, schema)
}
