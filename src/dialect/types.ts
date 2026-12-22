import type { ColumnTypeOf } from "../printer/ddl-types.ts"
import type { Printer } from "../printer/types.ts"
import type { SQLDialect } from "../types.ts"
import type { Capabilities } from "./capabilities.ts"
import type { FeatureName } from "./features.ts"
import type { DialectVersion, Engine } from "./version.ts"

export type { Capabilities, DialectVersion, Engine }

/**
 * A dialect created with a literal version or flavor is its name intersected with these two
 * phantom keys, so it is still a subtype of its name and no builder signature changes.
 */
export type Branded<N extends SQLDialect, F extends string, V extends string> = N & {
  readonly "~flavor": F
  readonly "~version": V
}

export interface Dialect<D extends SQLDialect = SQLDialect> {
  readonly name: D
  /** Set on the MySQL dialect only: `"mariadb"` when the server is MariaDB. */
  readonly flavor: "mysql" | "mariadb" | undefined
  /** `"mariadb"` for the MariaDB flavor, else the dialect name. */
  readonly engine: Engine
  /** The version given, or the oldest one sumak supports. For SQL Server the major is the product year. */
  readonly version: DialectVersion
  /** False when the minimum was assumed. */
  readonly versionGiven: boolean
  readonly capabilities: Capabilities
  /** True when a failed transaction also undoes the DDL it ran. MySQL commits implicitly on DDL. */
  readonly transactionalDdl: boolean
  /** True when the feature exists at this dialect's version. */
  supports(feature: FeatureName): boolean
  createPrinter(): Printer
  /** @internal The type a column has on this dialect. */
  readonly columnType: ColumnTypeOf
}

/** What a feature check reads: a dialect value, or the dialect name for "the oldest supported version". */
export type DialectLike = SQLDialect | Pick<Dialect, "name" | "engine" | "version">
