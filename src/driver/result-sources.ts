import type {
  ASTNode,
  ExpressionNode,
  SelectNode,
  SetOperation,
  TableRefNode,
} from "../ast/nodes.ts"
import type { CodecTables } from "../query/param-codecs.ts"
import { RAW_SENTINEL_RE, decodeIdentSentinel } from "../utils/raw-sentinel.ts"

/** The schema columns an output of a statement is made from. */
export interface OutputSource {
  /** Every column the output reads, through aliases, joins, derived tables and CTEs. */
  readonly columns: readonly string[]
  /** The output is the value of its one column, or the value of a call that returns one of its arguments. */
  readonly exact: boolean
}

export interface OutputSources {
  readonly outputs: Readonly<Record<string, OutputSource>>
  /** The columns read by outputs that have no name in the statement. */
  readonly unnamed: readonly string[]
}

interface Info {
  readonly refs: ReadonlySet<string>
  readonly exact: boolean
}

interface Entry {
  readonly key: string | undefined
  readonly info: Info
}

interface Listed {
  readonly entries: Entry[]
  readonly positional: boolean
}

type Source =
  | { readonly kind: "table"; readonly columns: readonly string[] }
  | { readonly kind: "derived"; readonly outputs: ReadonlyMap<string, Info> }

type Ctes = ReadonlyMap<string, ReadonlyMap<string, Info>>

interface Scope {
  readonly sources: Map<string, Source>
  readonly ctes: Ctes
  opaque: boolean
}

const NONE: Info = { refs: new Set(), exact: false }

const NOT_CARRYING_FUNCTIONS: ReadonlySet<string> = new Set(["COUNT", "SUM", "AVG"])
const KEEPS_ARGUMENT: ReadonlySet<string> = new Set(["MIN", "MAX", "COALESCE", "NULLIF"])
const NOT_CARRYING_OPERATORS: ReadonlySet<string> = new Set([
  "=",
  "<>",
  "!=",
  "<",
  ">",
  "<=",
  ">=",
  "AND",
  "OR",
  "NOT",
  "LIKE",
  "ILIKE",
  "NOT LIKE",
  "NOT ILIKE",
  "IS",
  "IS NOT",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
  "~",
  "~*",
  "!~",
  "!~*",
  "SIMILAR TO",
  "@>",
  "<@",
  "&&",
])
const NOT_CARRYING_NODES: ReadonlySet<string> = new Set([
  "between",
  "in",
  "is_null",
  "is_json",
  "exists",
  "quantified",
  "full_text_search",
  "literal",
  "param",
  "star",
])

const column = (name: string, exact = true): Info => ({ refs: new Set([name]), exact })

function merge(infos: readonly Info[], keepsValue: boolean): Info {
  const refs = new Set<string>()
  let exact = keepsValue
  for (const info of infos) {
    for (const ref of info.refs) refs.add(ref)
    if (info.refs.size > 0 && !info.exact) exact = false
  }
  if (refs.size === 0) return NONE
  return { refs, exact: exact && refs.size === 1 }
}

function rawInfo(sql: string): Info {
  const refs = new Set<string>()
  const text = sql.replace(RAW_SENTINEL_RE, (_, _param, ident: string | undefined) => {
    if (ident !== undefined) for (const part of decodeIdentSentinel(ident)) refs.add(part)
    return " "
  })
  for (const word of text.match(/[A-Za-z_][A-Za-z0-9_$]*/g) ?? []) refs.add(word)
  return refs.size === 0 ? NONE : { refs, exact: false }
}

function isNode(value: unknown): value is ExpressionNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ExpressionNode).type === "string"
  )
}

function outputName(expr: ExpressionNode): string | undefined {
  switch (expr.type) {
    case "column_ref":
      return expr.alias ?? expr.column
    case "aliased_expr":
      return expr.alias
    case "function_call":
    case "window_function":
    case "json_access":
      return expr.alias
    default:
      return undefined
  }
}

class Analyzer {
  readonly #tables: CodecTables

  constructor(tables: CodecTables) {
    this.#tables = tables
  }

  scopeOf(refs: readonly (object | undefined)[], ctes: Ctes): Scope {
    const scope: Scope = { sources: new Map(), ctes, opaque: false }
    for (const ref of refs as readonly (TableRefNode | SelectNode["from"] | undefined)[]) {
      if (ref === undefined) continue
      if (ref.type === "subquery") {
        if (ref.alias === undefined) scope.opaque = true
        else scope.sources.set(ref.alias, { kind: "derived", outputs: this.named(ref.query, ctes) })
        continue
      }
      if (ref.type !== "table_ref") {
        scope.opaque = true
        continue
      }
      const name = ref.alias ?? ref.name
      const cte = ctes.get(ref.name)
      if (cte !== undefined && ref.schema === undefined) {
        scope.sources.set(name, { kind: "derived", outputs: cte })
        continue
      }
      const key = ref.schema ? `${ref.schema}.${ref.name}` : ref.name
      const found = Object.hasOwn(this.#tables, key) ? this.#tables[key] : undefined
      if (found === undefined) scope.opaque = true
      else scope.sources.set(name, { kind: "table", columns: Object.keys(found.columns) })
    }
    return scope
  }

  ctesOf(node: { ctes: SelectNode["ctes"] }, outer: Ctes): Ctes {
    if (node.ctes.length === 0) return outer
    const ctes = new Map(outer)
    for (const cte of node.ctes) ctes.set(cte.name, this.named(cte.query, ctes))
    return ctes
  }

  named(query: SelectNode, outer: Ctes): Map<string, Info> {
    const out = new Map<string, Info>()
    for (const entry of this.select(query, outer).entries) {
      if (entry.key !== undefined) out.set(entry.key, entry.info)
    }
    return out
  }

  select(node: SelectNode, outer: Ctes): Listed {
    const ctes = this.ctesOf(node, outer)
    const scope = this.scopeOf([node.from, ...node.joins.map((j) => j.table)], ctes)
    const head = this.list(node.columns, scope)
    if (node.setOp === undefined) return head
    const branches: Listed[] = []
    const collect = (op: SetOperation | undefined): void => {
      if (op === undefined) return
      branches.push(this.select(op.query, ctes))
      collect(op.left)
    }
    collect(node.setOp)
    const all = [head, ...branches]
    const aligned = all.every((b) => b.positional && b.entries.length === head.entries.length)
    if (aligned) {
      return {
        positional: true,
        entries: head.entries.map((entry, i) => ({
          key: entry.key,
          info: merge(
            all.map((b) => b.entries[i]!.info),
            true,
          ),
        })),
      }
    }
    const everything = merge(
      all.flatMap((b) => b.entries.map((e) => e.info)),
      false,
    )
    return {
      positional: false,
      entries: head.entries.map((entry) => ({ key: entry.key, info: everything })),
    }
  }

  list(columns: readonly ExpressionNode[], scope: Scope): Listed {
    const entries: Entry[] = []
    let positional = true
    for (const expr of columns) {
      if (expr.type === "star") {
        const sources =
          expr.table === undefined ? [...scope.sources.values()] : [scope.sources.get(expr.table)]
        if (scope.opaque || sources.includes(undefined)) positional = false
        for (const source of sources) {
          if (source === undefined) continue
          if (source.kind === "derived") {
            for (const [key, info] of source.outputs) entries.push({ key, info })
          } else {
            for (const name of source.columns) entries.push({ key: name, info: column(name) })
          }
        }
        continue
      }
      entries.push({ key: outputName(expr), info: this.info(expr, scope) })
    }
    return { entries, positional }
  }

  info(expr: ExpressionNode, scope: Scope): Info {
    if (NOT_CARRYING_NODES.has(expr.type)) return NONE
    switch (expr.type) {
      case "column_ref":
        return this.resolve(expr.table, expr.column, scope)
      case "aliased_expr":
        return this.info(expr.expr, scope)
      case "cast":
        return this.info(expr.expr, scope)
      case "raw":
        return rawInfo(expr.sql)
      case "subquery":
        return this.nested(expr.query, scope)
      case "window_function":
        return merge([this.info(expr.fn, scope)], false)
      case "json_access":
        return merge([this.info(expr.expr, scope)], false)
      case "function_call": {
        const name = expr.name.toUpperCase()
        if (NOT_CARRYING_FUNCTIONS.has(name)) return NONE
        const args = expr.args.map((arg) => this.info(arg, scope))
        return merge(args, KEEPS_ARGUMENT.has(name))
      }
      case "case": {
        const results = expr.whens.map((w) => this.info(w.result, scope))
        if (expr.else_ !== undefined) results.push(this.info(expr.else_, scope))
        return merge(results, true)
      }
      case "binary_op":
        if (NOT_CARRYING_OPERATORS.has(expr.op.toUpperCase())) return NONE
        return merge([this.info(expr.left, scope), this.info(expr.right, scope)], false)
      case "unary_op":
        if (NOT_CARRYING_OPERATORS.has(expr.op.toUpperCase())) return NONE
        return merge([this.info(expr.operand, scope)], false)
      default:
        return merge(this.children(expr, scope), false)
    }
  }

  children(value: unknown, scope: Scope): Info[] {
    const out: Info[] = []
    const visit = (v: unknown): void => {
      if (Array.isArray(v)) {
        for (const item of v) visit(item)
      } else if (isNode(v)) {
        out.push(this.info(v, scope))
      } else if (typeof v === "object" && v !== null) {
        for (const item of Object.values(v)) visit(item)
      }
    }
    for (const [key, v] of Object.entries(value as object)) if (key !== "type") visit(v)
    return out
  }

  nested(query: SelectNode, scope: Scope): Info {
    const entries = this.select(query, scope.ctes).entries
    return merge(
      entries.map((e) => e.info),
      entries.length === 1,
    )
  }

  resolve(table: string | undefined, name: string, scope: Scope): Info {
    let source: Source | undefined
    if (table !== undefined) {
      source = scope.sources.get(table)
    } else {
      const owners = [...scope.sources.values()].filter((s) =>
        s.kind === "table" ? s.columns.includes(name) : s.outputs.has(name),
      )
      if (owners.length === 1 && !scope.opaque) source = owners[0]
    }
    if (source?.kind === "derived") return source.outputs.get(name) ?? column(name)
    return column(name)
  }
}

/**
 * The schema columns each output of a statement reads, for result plugins that act on a column
 * wherever its value comes back. A column name an expression mentions that cannot be resolved
 * counts as that column. @internal
 */
export function buildOutputSources(node: ASTNode, tables: CodecTables): OutputSources | undefined {
  const analyzer = new Analyzer(tables)
  let entries: Entry[]
  switch (node.type) {
    case "select":
      entries = analyzer.select(node, new Map()).entries
      break
    case "insert":
    case "update":
    case "delete":
    case "merge": {
      if (node.returning.length === 0) return undefined
      const ctes = analyzer.ctesOf(node, new Map())
      const scope = analyzer.scopeOf([node.type === "merge" ? node.target : node.table], ctes)
      entries = analyzer.list(node.returning, scope).entries
      break
    }
    default:
      return undefined
  }
  const outputs: Record<string, OutputSource> = {}
  const unnamed = new Set<string>()
  for (const { key, info } of entries) {
    if (key === undefined) {
      for (const ref of info.refs) unnamed.add(ref)
      continue
    }
    const previous = Object.hasOwn(outputs, key) ? outputs[key] : undefined
    const columns =
      previous === undefined ? [...info.refs] : [...new Set([...previous.columns, ...info.refs])]
    Object.defineProperty(outputs, key, {
      value: {
        columns,
        exact: (previous === undefined || previous.exact) && info.exact && columns.length === 1,
      },
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return { outputs, unnamed: [...unnamed] }
}
