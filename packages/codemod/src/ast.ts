import { parse, parseExpression } from "@babel/parser"
import type { ParserPlugin } from "@babel/parser"

/** A node of the Babel tree; each type has its own fields. */
export interface Node {
  readonly type: string
  readonly start: number
  readonly end: number
  readonly [field: string]: any
}

/** Called for each node, with its parents from the program down. */
export type Visit = (node: Node, parents: readonly Node[]) => void

const NOT_CODE = new Set([
  "comments",
  "errors",
  "extra",
  "innerComments",
  "leadingComments",
  "loc",
  "tokens",
  "trailingComments",
])

const EXTENSION = /\.([cm]?)([jt])s(x?)$/

/** Whether the codemod reads a file of this name as code. */
export function isCode(path: string): boolean {
  return EXTENSION.test(path)
}

/** The program of a file, or the object of a JSON file. A syntax error throws. */
export function parseCode(path: string, text: string): Node {
  if (!isCode(path)) return parseExpression(text, { attachComment: false }) as unknown as Node
  const [, flavor, language, jsx] = EXTENSION.exec(path)!
  const plugins: ParserPlugin[] = ["decorators-legacy", "explicitResourceManagement"]
  if (language === "t") plugins.push(["typescript", { dts: /\.d\.[cm]?ts$/.test(path) }])
  if (language === "j" || jsx === "x") plugins.push("jsx")
  const file = parse(text, {
    sourceType: flavor === "c" ? "unambiguous" : "module",
    allowReturnOutsideFunction: true,
    allowUndeclaredExports: true,
    attachComment: false,
    plugins,
  })
  return file.program as unknown as Node
}

function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as Node).type === "string"
}

export function walk(root: Node, visit: Visit): void {
  const parents: Node[] = []
  const step = (node: Node): void => {
    visit(node, parents)
    parents.push(node)
    for (const field of Object.keys(node)) {
      if (NOT_CODE.has(field)) continue
      const value: unknown = node[field]
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) step(item)
      } else if (isNode(value)) step(value)
    }
    parents.pop()
  }
  step(root)
}

/** The expression under `as T`, `satisfies T`, `<T>x` and `x!`. */
export function unwrap(node: Node): Node {
  let inner = node
  while (/^TS(?:As|Satisfies|NonNull)Expression$|^TSTypeAssertion$/.test(inner.type))
    inner = inner.expression as Node
  return inner
}

export const isFunction = (node: Node): boolean =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression"

export const isCall = (node: Node): boolean =>
  node.type === "CallExpression" || node.type === "OptionalCallExpression"

export const isMember = (node: Node): boolean =>
  node.type === "MemberExpression" || node.type === "OptionalMemberExpression"

/** The name of a property key, `"quoted"` included; undefined for a computed one. */
export function keyOf(property: Node): string | undefined {
  if (property.computed === true || property.key === undefined) return undefined
  const key = property.key as Node
  if (key.type === "Identifier") return key.name as string
  return key.type === "StringLiteral" ? (key.value as string) : undefined
}

/** The name after the dot of `x.name`. */
export function memberName(node: Node): string | undefined {
  return isMember(node) && node.computed !== true && node.property.type === "Identifier"
    ? (node.property.name as string)
    : undefined
}

export function propertyOf(object: Node, name: string): Node | undefined {
  return (object.properties as Node[]).find((property) => keyOf(property) === name)
}

/** The object literal in this argument of a call. */
export function objectArgument(call: Node, index = 0): Node | undefined {
  const argument = (call.arguments as Node[])[index]
  if (argument === undefined) return undefined
  const value = unwrap(argument)
  return value.type === "ObjectExpression" ? value : undefined
}

/** What a function gives back when it only returns one expression. */
export function returned(fn: Node): Node | undefined {
  const body = fn.body as Node
  if (body.type !== "BlockStatement") return body
  const last = (body.body as Node[]).at(-1)
  return last?.type === "ReturnStatement" && last.argument ? (last.argument as Node) : undefined
}

/** The names a pattern binds. */
export function boundNames(pattern: Node | null | undefined): string[] {
  if (!pattern) return []
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name as string]
    case "ObjectPattern":
      return (pattern.properties as Node[]).flatMap((p) =>
        boundNames((p.type === "RestElement" ? p.argument : p.value) as Node),
      )
    case "ArrayPattern":
      return (pattern.elements as (Node | null)[]).flatMap(boundNames)
    case "AssignmentPattern":
      return boundNames(pattern.left as Node)
    case "RestElement":
      return boundNames(pattern.argument as Node)
    case "TSParameterProperty":
      return boundNames(pattern.parameter as Node)
    default:
      return []
  }
}

/**
 * Whether something between a node and the root of the walk binds this name again. `parents` are
 * those {@link walk} gives for the node.
 */
export function isRebound(name: string, parents: readonly Node[]): boolean {
  const declares = (statement: Node | null | undefined): boolean => {
    if (statement?.type === "VariableDeclaration")
      return (statement.declarations as Node[]).some((d) => boundNames(d.id as Node).includes(name))
    return (
      /^(?:Function|Class)Declaration$/.test(statement?.type ?? "") && statement!.id?.name === name
    )
  }
  return parents.some((parent) => {
    if (Array.isArray(parent.params))
      return (parent.params as Node[]).some((p) => boundNames(p).includes(name))
    if (parent.type === "BlockStatement") return (parent.body as Node[]).some(declares)
    if (parent.type === "SwitchStatement")
      return (parent.cases as Node[]).some((c) => (c.consequent as Node[]).some(declares))
    if (parent.type === "CatchClause") return boundNames(parent.param as Node | null).includes(name)
    return declares((parent.init ?? parent.left) as Node | undefined)
  })
}

/** One call of a method chain. */
export interface Link {
  readonly name: string
  readonly args: readonly Node[]
  readonly call: Node
}

/** `db.selectFrom("users").where(...)` is the base `db` and two links. */
export interface Chain {
  readonly base: Node
  readonly links: readonly Link[]
}

export function chainOf(call: Node): Chain {
  const links: Link[] = []
  let node = call
  while (isCall(node)) {
    const name = memberName(node.callee as Node)
    if (name === undefined) break
    links.unshift({ name, args: node.arguments as Node[], call: node })
    node = unwrap(node.callee.object as Node)
  }
  return { base: node, links }
}

/** The method chains under a node, each from its last call. */
export function chainsIn(root: Node): Chain[] {
  const chains: Chain[] = []
  walk(root, (node, parents) => {
    if (!isCall(node) || memberName(node.callee as Node) === undefined) return
    const outer = parents.findLastIndex((parent) => unwrap(parent) !== node)
    const parent = parents[outer]
    const next = parents[outer - 1]
    const goesOn =
      parent !== undefined &&
      next !== undefined &&
      memberName(parent) !== undefined &&
      isCall(next) &&
      next.callee === parent
    if (!goesOn) chains.push(chainOf(node))
  })
  return chains
}

const ROOTS = new Set([
  "deleteFrom",
  "insertInto",
  "mergeInto",
  "restore",
  "selectFrom",
  "softDelete",
])

/** Where the statement of a chain starts: `selectFrom` and the like, or `update("table")`. */
export function statementStart(chain: Chain): Link | undefined {
  return chain.links.find(
    (link) =>
      ROOTS.has(link.name) || (link.name === "update" && link.args[0]?.type === "StringLiteral"),
  )
}
