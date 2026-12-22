import type { Driver } from "../driver/types.ts"
import { HISTORY_TABLE } from "../migrate/history-table.ts"
import type {
  IntrospectedEnum,
  IntrospectedFunction,
  IntrospectedFunctionArg,
  IntrospectedPolicy,
  IntrospectedSchema,
  IntrospectedTrigger,
  IntrospectedView,
} from "./types.ts"

type Objects = Pick<
  IntrospectedSchema,
  "enums" | "views" | "functions" | "triggers" | "rls" | "policies"
>

export const notExtensionOwned = (catalog: string, oid: string): string =>
  `NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = '${catalog}'::regclass AND dep.objid = ${oid} AND dep.deptype = 'e')`

const schemaField = (schema: string, home: string | undefined): { schema?: string } =>
  schema === (home ?? "public") ? {} : { schema }

/**
 * Objects of the home namespace carry no schema; the others carry theirs, and a trigger names its
 * function's schema unless it is the home. Left out, the home is public for the schema field and
 * the introspected namespace for the rest. `materialized` reads the materialized views too, as
 * views.
 */
export async function introspectPgObjects(
  driver: Driver,
  schema: string,
  home?: string,
  options: { readonly materialized?: boolean } = {},
): Promise<Required<Objects>> {
  const [enums, views, functions, triggers, rls, policies] = await Promise.all([
    readEnums(driver, schema, home ?? schema),
    readViews(driver, schema, home, options.materialized ? "'v', 'm'" : "'v'"),
    readFunctions(driver, schema, home),
    readTriggers(driver, schema, home),
    readRls(driver, schema, home ?? schema),
    readPolicies(driver, schema, home),
  ])
  return { enums, views, functions, triggers, rls, policies }
}

const inHome = (schema: string, home: string, name: string): string =>
  schema === home ? name : `${schema}.${name}`

async function readEnums(
  driver: Driver,
  schema: string,
  home: string,
): Promise<IntrospectedEnum[]> {
  const rows = (await driver.query(
    `SELECT t.typname AS name,
            ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS vals
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1 AND t.typtype = 'e' AND ${notExtensionOwned("pg_type", "t.oid")}
      ORDER BY t.typname`,
    [schema],
  )) as { name: string; vals: string[] }[]
  return rows.map((r) => ({ name: inHome(schema, home, r.name), values: [...r.vals] }))
}

async function readViews(
  driver: Driver,
  schema: string,
  home: string | undefined,
  kinds: string,
): Promise<IntrospectedView[]> {
  const rows = (await driver.query(
    `SELECT c.relname AS name, pg_get_viewdef(c.oid, true) AS def, c.relkind = 'm' AS materialized
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN (${kinds}) AND ${notExtensionOwned("pg_class", "c.oid")}
      ORDER BY c.relname`,
    [schema],
  )) as { name: string; def: string; materialized: boolean }[]
  const deps = (await driver.query(
    `SELECT DISTINCT v.relname AS view, d.relname AS dep
       FROM pg_rewrite r
       JOIN pg_class v ON v.oid = r.ev_class
       JOIN pg_namespace n ON n.oid = v.relnamespace
       JOIN pg_depend dp ON dp.classid = 'pg_rewrite'::regclass AND dp.objid = r.oid
                        AND dp.refclassid = 'pg_class'::regclass
       JOIN pg_class d ON d.oid = dp.refobjid
      WHERE n.nspname = $1 AND v.relkind IN (${kinds}) AND d.relkind IN (${kinds}) AND d.oid <> v.oid`,
    [schema],
  )) as { view: string; dep: string }[]
  const needs = new Map<string, Set<string>>()
  for (const d of deps) needs.set(d.view, (needs.get(d.view) ?? new Set()).add(d.dep))
  const byName = new Map(rows.map((r) => [r.name, r]))
  return topological(
    rows.map((r) => r.name),
    (name) => needs.get(name) ?? [],
  ).map((name) => ({
    name,
    ...schemaField(schema, home),
    definition: byName.get(name)!.def.trim().replace(/;$/, ""),
    ...(byName.get(name)!.materialized ? { materialized: true } : {}),
  }))
}

interface FunctionRow {
  name: string
  body: string
  language: string
  volatility: string
  strict: boolean
  definer: boolean
  parallel: string
  result: string
  args_text: string
  arg_names: string[] | null
  arg_modes: string[] | null
  arg_types: string[]
}

const NAME_MODES: Record<string, IntrospectedFunctionArg["mode"] | "IN"> = {
  i: "IN",
  o: "OUT",
  b: "INOUT",
  v: "VARIADIC",
}

async function readFunctions(
  driver: Driver,
  schema: string,
  home: string | undefined,
): Promise<IntrospectedFunction[]> {
  const rows = (await driver.query(
    `SELECT p.proname AS name, p.prosrc AS body, l.lanname AS language,
            p.provolatile::text AS volatility, p.proisstrict AS strict, p.prosecdef AS definer,
            p.proparallel::text AS parallel,
            pg_get_function_result(p.oid) AS result,
            pg_get_function_arguments(p.oid) AS args_text,
            p.proargnames AS arg_names,
            p.proargmodes::text[] AS arg_modes,
            ARRAY(SELECT format_type(u.t, NULL)
                    FROM unnest(COALESCE(p.proallargtypes, p.proargtypes::oid[])) WITH ORDINALITY AS u(t, ord)
                   ORDER BY u.ord) AS arg_types
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = $1 AND p.prokind = 'f' AND l.lanname IN ('sql', 'plpgsql')
        AND ${notExtensionOwned("pg_proc", "p.oid")}
      ORDER BY p.proname, p.oid`,
    [schema],
  )) as unknown as FunctionRow[]

  const out: IntrospectedFunction[] = []
  for (const r of rows) {
    const args = functionArgs(r)
    if (args === undefined || /^TABLE\s*\(/i.test(r.result)) continue
    const fn: IntrospectedFunction = {
      name: r.name,
      ...schemaField(schema, home),
      args,
      returns: r.result,
      language: r.language as "sql" | "plpgsql",
      body: r.body,
      ...(r.volatility === "i" ? { volatility: "immutable" as const } : {}),
      ...(r.volatility === "s" ? { volatility: "stable" as const } : {}),
      ...(r.strict ? { strict: true } : {}),
      ...(r.definer ? { security: "definer" as const } : {}),
      ...(r.parallel === "s" ? { parallel: "safe" as const } : {}),
      ...(r.parallel === "r" ? { parallel: "restricted" as const } : {}),
    }
    out.push(fn)
  }
  const byIndex = out.map((f) => f)
  return topological(
    byIndex.map((_, i) => String(i)),
    (key) => {
      const f = byIndex[Number(key)]!
      const found: string[] = []
      byIndex.forEach((g, j) => {
        if (j === Number(key) || g.name === f.name) return
        if (new RegExp(`\\b${escapeRegExp(g.name)}\\s*\\(`, "i").test(f.body)) found.push(String(j))
      })
      return found
    },
  ).map((key) => byIndex[Number(key)]!)
}

function functionArgs(r: FunctionRow): IntrospectedFunctionArg[] | undefined {
  const texts = splitTopLevel(r.args_text, ",")
  const modes = r.arg_modes ?? r.arg_types.map(() => "i")
  if (texts.length !== r.arg_types.length && r.arg_types.length > 0) return undefined
  const out: IntrospectedFunctionArg[] = []
  for (let i = 0; i < r.arg_types.length; i++) {
    const name = r.arg_names?.[i]
    const mode = NAME_MODES[modes[i]!]
    if (!name || mode === undefined) return undefined
    const defaultAt = findTopLevel(texts[i]!, " DEFAULT ")
    out.push({
      name,
      type: r.arg_types[i]!,
      ...(mode === "IN" ? {} : { mode }),
      ...(defaultAt === -1
        ? {}
        : { default: texts[i]!.slice(defaultAt + " DEFAULT ".length).trim() }),
    })
  }
  return out
}

const TRIGGER_ROW = 1
const TRIGGER_BEFORE = 2
const TRIGGER_INSERT = 4
const TRIGGER_DELETE = 8
const TRIGGER_UPDATE = 16
const TRIGGER_TRUNCATE = 32
const TRIGGER_INSTEAD = 64

async function readTriggers(
  driver: Driver,
  schema: string,
  home: string | undefined,
): Promise<IntrospectedTrigger[]> {
  const rows = (await driver.query(
    `SELECT t.tgname AS name, c.relname AS table_name, t.tgtype::int AS tgtype,
            pg_get_triggerdef(t.oid, true) AS def,
            ARRAY(SELECT a.attname::text
                    FROM unnest(t.tgattr::int2[]) WITH ORDINALITY AS k(n, ord)
                    JOIN pg_attribute a ON a.attrelid = t.tgrelid AND a.attnum = k.n
                   ORDER BY k.ord) AS update_cols,
            fn.proname AS fn_name, fns.nspname AS fn_schema,
            t.tgnargs::int AS nargs, encode(t.tgargs, 'escape') AS args,
            (t.tgconstraint <> 0 AND t.tgdeferrable) AS is_constraint, t.tginitdeferred AS initially_deferred
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc fn ON fn.oid = t.tgfoid
       JOIN pg_namespace fns ON fns.oid = fn.pronamespace
      WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgparentid = 0
        AND ${notExtensionOwned("pg_class", "c.oid")}
      ORDER BY c.relname, t.tgname`,
    [schema],
  )) as {
    name: string
    table_name: string
    tgtype: number
    def: string
    update_cols: string[]
    fn_name: string
    fn_schema: string
    nargs: number
    args: string
    is_constraint: boolean
    initially_deferred: boolean
  }[]

  return rows.map((r) => {
    const events: IntrospectedTrigger["events"][number][] = []
    if (r.tgtype & TRIGGER_INSERT) events.push("INSERT")
    if (r.tgtype & TRIGGER_UPDATE) events.push("UPDATE")
    if (r.tgtype & TRIGGER_DELETE) events.push("DELETE")
    if (r.tgtype & TRIGGER_TRUNCATE) events.push("TRUNCATE")
    const when = whenClause(r.def)
    return {
      name: r.name,
      table: r.table_name,
      ...schemaField(schema, home),
      timing:
        r.tgtype & TRIGGER_INSTEAD ? "INSTEAD OF" : r.tgtype & TRIGGER_BEFORE ? "BEFORE" : "AFTER",
      events,
      ...(r.update_cols.length > 0 ? { updateOf: [...r.update_cols] } : {}),
      forEach: r.tgtype & TRIGGER_ROW ? "ROW" : "STATEMENT",
      ...(when === undefined ? {} : { when }),
      functionName: r.fn_name,
      ...(r.fn_schema === (home ?? schema) ? {} : { functionSchema: r.fn_schema }),
      ...(r.nargs > 0 ? { functionArgs: triggerArgs(r.args) } : {}),
      ...(r.is_constraint ? { constraint: { initiallyDeferred: r.initially_deferred } } : {}),
    } satisfies IntrospectedTrigger
  })
}

function triggerArgs(encoded: string): string[] {
  return encoded
    .split("\\000")
    .slice(0, -1)
    .map((a) => a.replaceAll("\\\\", "\\"))
}

function whenClause(def: string): string | undefined {
  let depth = 0
  let quote: string | undefined
  for (let i = 0; i < def.length; i++) {
    const ch = def[i]!
    if (quote) {
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === "(") depth++
    else if (ch === ")") depth--
    else if (depth === 0 && def.startsWith(" WHEN (", i)) {
      const start = i + " WHEN (".length
      let d = 1
      let q: string | undefined
      for (let j = start; j < def.length; j++) {
        const c = def[j]!
        if (q) {
          if (c === q) q = undefined
        } else if (c === "'" || c === '"') q = c
        else if (c === "(") d++
        else if (c === ")" && --d === 0) return def.slice(start, j).trim()
      }
      return undefined
    }
  }
  return undefined
}

async function readRls(
  driver: Driver,
  schema: string,
  home: string,
): Promise<Record<string, "enable" | "force">> {
  const rows = (await driver.query(
    `SELECT c.relname AS name, c.relforcerowsecurity AS forced
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND c.relrowsecurity
        AND c.relname <> '${HISTORY_TABLE}'
        AND ${notExtensionOwned("pg_class", "c.oid")}
      ORDER BY c.relname`,
    [schema],
  )) as { name: string; forced: boolean }[]
  return Object.fromEntries(
    rows.map((r) => [inHome(schema, home, r.name), r.forced ? "force" : "enable"] as const),
  )
}

async function readPolicies(
  driver: Driver,
  schema: string,
  home: string | undefined,
): Promise<IntrospectedPolicy[]> {
  const rows = (await driver.query(
    `SELECT policyname AS name, tablename AS table_name, permissive, roles::text[] AS roles,
            cmd, qual, with_check
       FROM pg_policies
      WHERE schemaname = $1
        AND ${notExtensionOwned("pg_class", "format('%I.%I', schemaname, tablename)::regclass")}
      ORDER BY tablename, policyname`,
    [schema],
  )) as {
    name: string
    table_name: string
    permissive: string
    roles: string[]
    cmd: IntrospectedPolicy["command"]
    qual: string | null
    with_check: string | null
  }[]
  return rows.map((r) => ({
    name: r.name,
    table: r.table_name,
    ...schemaField(schema, home),
    command: r.cmd,
    permissive: r.permissive === "PERMISSIVE",
    roles: r.roles.length === 1 && r.roles[0] === "public" ? [] : [...r.roles],
    ...(r.qual === null ? {} : { using: r.qual }),
    ...(r.with_check === null ? {} : { withCheck: r.with_check }),
  }))
}

function topological(names: string[], needs: (name: string) => Iterable<string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const visit = (name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    for (const dep of needs(name)) visit(dep)
    out.push(name)
  }
  for (const name of names) visit(name)
  return out
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function scan(text: string, onTop: (i: number) => boolean | void): void {
  let depth = 0
  let quote: string | undefined
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote) {
      if (ch === quote) quote = undefined
    } else if (ch === "'" || ch === '"') quote = ch
    else if (ch === "(" || ch === "[") depth++
    else if (ch === ")" || ch === "]") depth--
    else if (depth === 0 && onTop(i) === true) return
  }
}

function splitTopLevel(text: string, separator: string): string[] {
  if (text.trim() === "") return []
  const parts: string[] = []
  let start = 0
  scan(text, (i) => {
    if (text[i] === separator) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  })
  parts.push(text.slice(start))
  return parts.map((p) => p.trim())
}

function findTopLevel(text: string, needle: string): number {
  let found = -1
  scan(text, (i) => {
    if (text.startsWith(needle, i)) {
      found = i
      return true
    }
  })
  return found
}
