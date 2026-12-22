import type { ErrorReader } from "../driver/error-readers.ts"
import { readErrorsWith } from "../driver/native-error.ts"
import { InvalidArgumentError, InvalidConfigError } from "../errors.ts"
import type { ColumnTypeOf } from "../printer/ddl-types.ts"
import type { Printer } from "../printer/types.ts"
import type { SQLDialect } from "../types.ts"
import { echo, quote } from "../utils/quote.ts"
import type { Capabilities } from "./capabilities.ts"
import { featureNames } from "./feature-names.ts"
import { supportsDef } from "./features.ts"
import type { RefusedFeatures } from "./refused.ts"
import type { Dialect } from "./types.ts"
import { engineOf, MINIMUM_VERSIONS, parseVersion } from "./version.ts"
import type { DialectVersion } from "./version.ts"

export function rejectOptions(
  engine: SQLDialect,
  options: object | undefined,
  allowed: readonly string[],
): void {
  if (options === undefined) return
  if (typeof options !== "object" || options === null) {
    throw new InvalidConfigError(`${engine}Dialect() takes an options object`, "dialect")
  }
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) {
      throw new InvalidConfigError(
        `${engine}Dialect() has no option ${quote(key)}; its options are ${allowed.join(", ")}`,
        `dialect.${key}`,
      )
    }
  }
}

/** What only one database needs: each dialect factory names its own, so no other is bundled. */
interface DialectParts {
  readonly refused: RefusedFeatures
  readonly errors: ErrorReader
  readonly columnType: ColumnTypeOf
  capabilities(version: DialectVersion): Capabilities
  printer(dialect: Dialect): Printer
}

export function makeDialect<D extends SQLDialect>(
  name: SQLDialect,
  flavor: "mysql" | "mariadb" | undefined,
  given: unknown,
  { refused, errors, columnType, capabilities: capabilitiesOf, printer }: DialectParts,
): Dialect<D> {
  readErrorsWith(name, errors)
  const engine = engineOf(name, flavor)
  const versionGiven = given !== undefined
  const version = versionGiven
    ? parseVersion(engine, given)
    : Object.freeze(MINIMUM_VERSIONS[engine])
  const capabilities = capabilitiesOf(version)
  const dialect: Dialect = Object.freeze({
    name,
    flavor,
    engine,
    version,
    versionGiven,
    capabilities,
    transactionalDdl: capabilities.transactionalDdl,
    supports: (feature: Parameters<Dialect["supports"]>[0]) => {
      if (!featureNames().has(feature)) {
        throw new InvalidArgumentError(
          `dialect.supports() takes the name of a feature in FEATURES, got ${echo(feature)}.`,
        )
      }
      const def = refused[feature]
      return def === undefined || supportsDef(dialect, def)
    },
    createPrinter: () => printer(dialect),
    columnType,
  })
  return dialect as Dialect<D>
}
