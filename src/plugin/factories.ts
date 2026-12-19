import { AuditTimestampPlugin } from "./audit-timestamp.ts"
import type { AuditTimestampConfig } from "./audit-timestamp.ts"
import { CamelCasePlugin } from "./camel-case.ts"
import { DataMaskingPlugin } from "./data-masking.ts"
import type { DataMaskingConfig } from "./data-masking.ts"
import { debugLogger as debugLoggerImpl } from "./debug-logger.ts"
import { defaults as defaultsImpl } from "./defaults.ts"
import { MultiTenantPlugin } from "./multi-tenant.ts"
import type { MultiTenantConfig } from "./multi-tenant.ts"
import { normalizeStrings as normalizeStringsImpl } from "./normalize-strings.ts"
import { OptimisticLockPlugin } from "./optimistic-lock.ts"
import type { OptimisticLockConfig } from "./optimistic-lock.ts"
import { QueryLimitPlugin } from "./query-limit.ts"
import type { QueryLimitConfig } from "./query-limit.ts"
import { SoftDeletePlugin } from "./soft-delete.ts"
import type { SoftDeletePluginConfig } from "./soft-delete.ts"
import type { SumakPlugin } from "./types.ts"
import { validators as validatorsImpl } from "./validators.ts"
import { WithSchemaPlugin } from "./with-schema.ts"

/**
 * Factory functions for every built-in plugin.
 *
 * These wrap the underlying plugin classes so you don't need `new`, can pass
 * options as plain objects, and get better tree-shaking.
 *
 * ```ts
 * import { audit, multiTenant, softDelete, sumak } from "sumak"
 * import { pgDialect } from "sumak/pg"
 *
 * declare const ctx: { tenantId: number }
 *
 * const db = sumak({
 *   dialect: pgDialect(),
 *   schema,
 *   plugins: [
 *     softDelete({ tables: ["users"] }),
 *     audit({ tables: ["users"] }),
 *     multiTenant({ tables: ["users"], tenantId: () => ctx.tenantId }),
 *   ],
 * })
 * ```
 */

export function softDelete(config: SoftDeletePluginConfig): SumakPlugin {
  return new SoftDeletePlugin(config)
}

export function audit(config: AuditTimestampConfig): SumakPlugin {
  return new AuditTimestampPlugin(config)
}

export function multiTenant(config: MultiTenantConfig): SumakPlugin {
  return new MultiTenantPlugin(config)
}

export function queryLimit(config?: QueryLimitConfig): SumakPlugin {
  return new QueryLimitPlugin(config)
}

export function withSchema(schema: string): SumakPlugin {
  return new WithSchemaPlugin(schema)
}

export function camelCase(): SumakPlugin {
  return new CamelCasePlugin()
}

export function optimisticLock(config: OptimisticLockConfig): SumakPlugin {
  return new OptimisticLockPlugin(config)
}

export function dataMasking(config: DataMaskingConfig): SumakPlugin {
  return new DataMaskingPlugin(config)
}

export const normalizeStrings = normalizeStringsImpl

export const defaults = defaultsImpl

export const debugLogger = debugLoggerImpl

export const validators = validatorsImpl

export { subjectType } from "./subject-type.ts"
export type { SubjectTypeConfig } from "./subject-type.ts"

export { caslAuthz } from "./casl.ts"
export type { CaslAuthzConfig } from "./casl.ts"
