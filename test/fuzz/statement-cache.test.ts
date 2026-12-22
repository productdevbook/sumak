import fc from "fast-check"
import { describe, expect, it } from "vitest"

import type { ASTNode } from "../../src/ast/nodes.ts"
import { statementInfoOf } from "../../src/driver/statement.ts"
import {
  audit,
  multiTenant,
  queryLimit,
  softDelete,
  withSchema,
} from "../../src/plugin/factories.ts"
import type { QueryContext } from "../../src/query/context.ts"
import { Draft } from "../../src/query/draft.ts"
import type { SumakConfig } from "../../src/sumak.ts"
import { sumak } from "../../src/sumak.ts"
import type { CompiledQuery } from "../../src/types.ts"
import { dialects } from "../query/fixture.ts"
import { schema, statement, withOtherValues } from "./statements.ts"

type Name = keyof typeof dialects
type Options = Pick<
  SumakConfig<typeof schema>,
  "normalize" | "maxParameters" | "inList" | "plugins" | "hooks"
>

interface Context {
  readonly tenant: unknown
}

const tenantId = (context: Context): unknown => context.tenant
const tenant = multiTenant({ tables: ["posts"], column: "userId", tenantId })
const strict = multiTenant({ tables: ["posts"], column: "userId", tenantId, strict: true })
const everywhere = multiTenant({ tables: ["posts", "users"], column: "total", tenantId })
const fixed = multiTenant({ tables: ["posts"], column: "userId", tenantId: 1 })
const alive = softDelete({ tables: ["users"], column: "seenAt" })
const stamped = audit({ tables: ["users"], createdAt: "seenAt", updatedAt: "settings" })

const OPTIONS: readonly Options[] = [
  {},
  { normalize: false },
  { maxParameters: 3 },
  { inList: "array" },
  { plugins: [tenant] },
  { plugins: [tenant, alive, queryLimit()] },
  { plugins: [stamped, alive, everywhere] },
  { plugins: [everywhere, stamped, withSchema("app")] },
  { plugins: [strict, alive] },
  { plugins: [fixed, queryLimit({ maxRows: 2 })] },
]

/** Small, so that a statement also binds and writes the id of its own tenant. */
const tenants = fc.array(
  fc.oneof(
    { weight: 9, arbitrary: fc.integer({ min: 0, max: 4 }) },
    { weight: 1, arbitrary: fc.constantFrom<unknown>("a", 1n, 1.5, true, null, undefined) },
  ),
  { minLength: 6, maxLength: 6 },
)

/** An instance, and how many statements it has printed. */
function instance(name: Name, options: Options) {
  let printed = 0
  const given = dialects[name]
  const dialect = {
    ...given,
    createPrinter() {
      printed++
      return given.createPrinter()
    },
  }
  const db = sumak({ dialect, schema, ...options } as SumakConfig<typeof schema>)
  return { db, printed: () => printed }
}

/** Everything a caller can see of a compile, or the error it threw. */
function outcome(
  { db: given }: ReturnType<typeof instance>,
  node: ASTNode,
  context: Context,
  compile = (ctx: QueryContext): CompiledQuery => ctx.compile(node),
): unknown {
  const db = given.withContext(context)
  try {
    const query = compile(db.internals().ctx)
    const info = statementInfoOf(query)
    const plan = db.resultPlan(node)
    return {
      query,
      facts: info?.facts,
      label: info?.label,
      hidden: info?.sensitiveParams(query.params.length),
      decoded: plan?.columns.map(({ key }) => key),
      bigint: plan?.bigint,
    }
  } catch (error) {
    // Both sides of a comparison would have it.
    if (error instanceof ReferenceError) throw error
    const { name, message, code } = error as Error & { code?: unknown }
    return { name, message, code }
  }
}

describe.each(Object.keys(dialects) as Name[])("statements an instance has seen on %s", (name) => {
  it("compile to what a new instance makes of them", () => {
    let reused = 0
    fc.assert(
      fc.property(
        fc.array(statement, { minLength: 1, maxLength: 4 }),
        fc.constantFrom(...OPTIONS),
        tenants,
        (nodes, options, ids) => {
          const warm = instance(name, options)
          for (let call = 0; call < 6; call++) {
            for (const node of nodes) {
              const given = withOtherValues(node, call)
              const before = warm.printed()
              const context = { tenant: ids[call] }
              const got = outcome(warm, given, context)
              if (warm.printed() === before && "query" in (got as object)) reused++
              expect(got).toEqual(outcome(instance(name, options), given, context))
            }
          }
        },
      ),
      { numRuns: 400 },
    )
    expect(reused).toBeGreaterThan(100)
  })
})

describe.each(Object.keys(dialects) as Name[])(
  "columns that lose their qualifier on %s",
  (name) => {
    it("are the same whether the statement is seen by a hook or not", () => {
      fc.assert(
        fc.property(
          statement,
          fc.constantFrom("users", "posts", "u"),
          fc.constantFrom<Options>({}, { normalize: false }, { inList: "array" }),
          (node, alias, options) => {
            const context = { tenant: 1 }
            const compile = (ctx: QueryContext): CompiledQuery =>
              ctx.compileDraft!(new Draft(node, alias))
            const hooks = { "query:before": () => undefined }
            expect(outcome(instance(name, options), node, context, compile)).toEqual(
              outcome(instance(name, { ...options, hooks }), node, context, compile),
            )
          },
        ),
        { numRuns: 400 },
      )
    })
  },
)
