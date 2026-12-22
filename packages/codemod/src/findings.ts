import {
  chainsIn,
  isFunction,
  keyOf,
  memberName,
  objectArgument,
  propertyOf,
  statementStart,
  unwrap,
  walk,
} from "./ast.ts"
import type { Chain, Node } from "./ast.ts"
import type { Heading } from "./headings.ts"
import type { Finding, Project } from "./project.ts"
import type { SourceFile } from "./source-file.ts"
import { isCrowdedStar } from "./transforms/imports.ts"

type Report = (node: Node, message: string, heading: Heading) => void

/** What changed since 0.3 and is not rewritten, wherever the code shows that it uses it. */
export function findingsIn(project: Project): Finding[] {
  const found: Finding[] = []
  const files = [...project.files.values()]
  const uses = (source: string) =>
    files.some((file) => file.imports.some((i) => i.source === source))
  const databases: Databases = {
    pgWithoutCursor: files.some((file) =>
      file.callsOf(["sumak/drivers/pg"], "pgDriver").some((call) => {
        const options = objectArgument(call, 1)
        return !options || !propertyOf(options, "cursor")
      }),
    ),
    pg: uses("sumak/pg") || uses("sumak/drivers/pg"),
    mysql: uses("sumak/mysql") || uses("sumak/drivers/mysql2"),
  }
  for (const file of files) {
    const report: Report = (node, message, heading) =>
      found.push({ file, offset: node.start, message, heading })
    inImports(file, report)
    inReExports(file, report)
    inCalls(file, report)
    inCode(file, report)
    for (const chain of chainsIn(file.program)) inStatement(file, chain, databases, report)
  }
  inSchemas(project, databases, found)
  return found
}

interface Databases {
  readonly pg: boolean
  /** A `pgDriver()` that cannot stream. */
  readonly pgWithoutCursor: boolean
  readonly mysql: boolean
}

/** Functions that a dialect prints only for a server newer than its default. */
const NEEDS_VERSION: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "sumak/pg": {
    anyValue: "PostgreSQL 16",
    jsonExists: "PostgreSQL 17",
    jsonQuery: "PostgreSQL 17",
    jsonValue: "PostgreSQL 17",
  },
  "sumak/mssql": {
    dateTrunc: "SQL Server 2022",
    greatest: "SQL Server 2022",
    jsonBuildObject: "SQL Server 2022",
    jsonExists: "SQL Server 2022",
    least: "SQL Server 2022",
  },
}

/** The names whose calls are read; a second binding of one hides them. */
const READ = ["camelCase", "createOtelListener", "defineConfig", "defineSchema", "sumak"]

function inImports(file: SourceFile, report: Report): void {
  for (const { source, name, local, specifier } of file.imports) {
    const version = NEEDS_VERSION[source]?.[name]
    if (version !== undefined)
      report(
        specifier,
        `${name}() needs ${version}: pass the version of your server to the dialect`,
        "Dialect versions",
      )
    if (source === "sumak/sqlite" && (name === "cube" || name === "rollup"))
      report(
        specifier,
        `${name}() is gone: SQLite has no ${name.toUpperCase()}`,
        "Queries and printing",
      )
    if (source.startsWith("sumak") && READ.includes(name) && file.declared.has(local))
      report(
        specifier,
        `"${local}" is bound a second time in this file, so its calls were not read`,
        "Entries and names",
      )
  }
}

function inReExports(file: SourceFile, report: Report): void {
  for (const node of file.program.body as Node[])
    if (node.source?.value === "sumak/schema" && isCrowdedStar(file, node))
      report(
        node,
        '"sumak/schema" is "sumak" now, which exports more names: list the ones to re-export, as a name two modules give is exported by neither',
        "Entries and names",
      )
}

const OLD_CONFIG = ["dialect", "driver", "schema", "outFile"]

/** Calls of plugins and functions that kept their name and do something else. */
const CHANGED: readonly {
  readonly source: string
  readonly name: string
  readonly message: string
  readonly heading: Heading
}[] = [
  {
    source: "sumak",
    name: "queryLimit",
    message: "queryLimit() limits the statement only, no longer its subqueries and CTEs",
    heading: "queryLimit limits the statement only",
  },
  {
    source: "sumak",
    name: "softDelete",
    message:
      "softDelete() also filters LEFT, RIGHT and FULL joins, UPDATE ... FROM, DELETE ... USING and MERGE",
    heading: "Pipeline and plugins",
  },
  {
    source: "sumak",
    name: "caslAuthz",
    message:
      "caslAuthz() follows the priority of CASL: a cannot() limits only the can() rules before it",
    heading: "Pipeline and plugins",
  },
  {
    source: "sumak/otel",
    name: "createOtelListener",
    message:
      "the names of the spans and their attributes changed: dashboards and alerts need the new ones",
    heading: "Logs, events and OpenTelemetry",
  },
]

function inCalls(file: SourceFile, report: Report): void {
  for (const { source, name, message, heading } of CHANGED)
    for (const call of file.callsOf([source], name)) report(call, message, heading)

  for (const call of file.callsOf(["sumak"], "debugLogger")) {
    const options = objectArgument(call)
    if (options && propertyOf(options, "sink") && !propertyOf(options, "params"))
      report(
        call,
        'the entries of debugLogger() hold types, not values, unless params is "show"',
        "Logs, events and OpenTelemetry",
      )
  }
  for (const call of file.callsOf(["sumak/otel"], "createOtelListener")) {
    const options = objectArgument(call)
    if (options && propertyOf(options, "dbSystem"))
      report(
        call,
        "dbSystem is gone: the system comes from the dialect",
        "Logs, events and OpenTelemetry",
      )
  }
  for (const call of file.callsOf(["sumak/cli"], "defineConfig")) {
    const config = objectArgument(call)
    if (config && OLD_CONFIG.some((key) => propertyOf(config, key)))
      report(
        call,
        "defineConfig() takes db, the sumak() instance; the driver or the schema given here could not be moved for certain",
        "The config takes the sumak instance",
      )
  }
}

/** Keys that are gone and that no other API has. */
const REMOVED_KEYS: Readonly<Record<string, readonly [message: string, heading: Heading]>> = {
  captureTransactions: [
    "captureTransactions is gone: every pool runs a transaction on one connection",
    "Drivers and transactions",
  ],
  deduplicatePredicates: ["the option deduplicatePredicates is gone", "Pipeline and plugins"],
  optimizeQueries: [
    "optimizeQueries is gone, and so are the built-in rules: your own go in optimize: { rules }",
    "Pipeline and plugins",
  ],
  simplifyNegation: ["the option simplifyNegation is gone", "Pipeline and plugins"],
}

/** Error classes that are abstract now, or that take other arguments. */
const NEW_ARGUMENTS = [
  "EmptyQueryError",
  "MigrationRequiresDriverError",
  "SecurityError",
  "SumakError",
  "UnexpectedRowCountError",
]

/** SQLSTATE of the classes a program tests for, and the codes of MySQL and SQLite. */
const NATIVE_CODE = /^(?:(?:08|22|23|25|40|42|53|55|57)[0-9A-Z]{3}|ER_[A-Z_]+|SQLITE_[A-Z_]+)$/

const isCodeOf = (node: Node): boolean => memberName(unwrap(node)) === "code"
const isNativeCode = (node: Node | null | undefined): boolean =>
  node?.type === "StringLiteral" && NATIVE_CODE.test(node.value as string)

function inCode(file: SourceFile, report: Report): void {
  const importsSumak = file.imports.some((i) => i.source.startsWith("sumak"))
  const nativeCode = (node: Node) =>
    report(
      node,
      "an error of the database is a DbError: test error.kind, or error.nativeCode for this code",
      "Database errors",
    )
  walk(file.program, (node) => {
    switch (node.type) {
      case "BinaryExpression": {
        const [left, right] = [node.left, node.right] as [Node, Node]
        if (/^[!=]==?$/.test(node.operator as string)) {
          if ((isCodeOf(left) && isNativeCode(right)) || (isCodeOf(right) && isNativeCode(left)))
            nativeCode(node)
        } else if (importsSumak && node.operator === "instanceof") {
          const name = right.name as string | undefined
          if (name === "RangeError" || name === "TypeError")
            report(
              node,
              `the builders throw InvalidArgumentError where they threw ${name}`,
              "Errors",
            )
        }
        break
      }
      case "SwitchStatement":
        if (isCodeOf(node.discriminant as Node))
          for (const { test } of node.cases as Node[])
            if (isNativeCode(test as Node | null)) nativeCode(test as Node)
        break
      case "NewExpression": {
        const name = NEW_ARGUMENTS.find((known) =>
          file.refersTo(node.callee as Node, ["sumak", "sumak/migrate"], known),
        )
        if (name !== undefined)
          report(node, `the constructor of ${name} changed, or the class is abstract now`, "Errors")
        break
      }
      case "ObjectProperty": {
        const removed = importsSumak ? REMOVED_KEYS[keyOf(node) ?? ""] : undefined
        if (removed && Object.hasOwn(REMOVED_KEYS, keyOf(node)!)) report(node, ...removed)
        break
      }
      case "ObjectExpression":
        if (importsSumak && isDriver(node))
          report(
            node,
            "a driver declares its capabilities, and how it holds connections",
            "Driver capabilities",
          )
        break
      case "TaggedTemplateExpression":
        if (file.refersTo(node.tag as Node, ["sumak"], "sql"))
          for (const value of node.quasi.expressions as Node[])
            if (/^(?:Object|Array)Expression$/.test(unwrap(value).type))
              report(
                value,
                "an object or an array is no parameter: write sql.json(value) or sql.array(values)",
                "Queries and printing",
              )
        break
      default:
    }
  })
}

const isDriver = (node: Node): boolean =>
  ["query", "execute"].every((name) => propertyOf(node, name) !== undefined) &&
  !propertyOf(node, "capabilities")

const BEFORE_HOOK = /^(?:delete|insert|merge|query|select|update):before$/
const SET_OPERATORS = /^(?:union|intersect|except)(?:All)?$/

function inStatement(file: SourceFile, chain: Chain, databases: Databases, report: Report): void {
  const { base, links } = chain
  const calls = (name: string) => links.find((link) => link.name === name)
  const hook = calls("hook")
  if (hook?.args[0]?.type === "StringLiteral" && BEFORE_HOOK.test(hook.args[0].value as string))
    report(
      hook.call,
      "a before-hook runs before the plugins and sees no predicate they add",
      "Pipeline and plugins",
    )
  const transaction = calls("transaction")
  if (transaction && links.at(-1) === transaction)
    outerInstance(file, base, transaction.args[0], report)

  const start = statementStart(chain)
  if (!start) return
  const stream = calls("stream")
  if (stream && databases.pgWithoutCursor)
    report(
      stream.call,
      ".stream() on PostgreSQL needs pg-cursor: pgDriver(pool, { cursor: Cursor })",
      "Streams",
    )
  const operators = new Set(
    links.map((link) => link.name).filter((name) => SET_OPERATORS.test(name)),
  )
  if (operators.size > 1)
    report(
      start.call,
      "different set operators in one chain are applied from left to right now, which can change the rows",
      "Queries and printing",
    )
  if (calls("cursor") && calls("orderBy"))
    report(
      start.call,
      ".cursor() throws after .orderBy(): put the ordering in cursor()",
      "Queries and printing",
    )
  if (databases.mysql && start.name === "insertInto" && calls("with") && calls("values"))
    report(
      start.call,
      "MySQL has no WITH in front of INSERT ... VALUES, and it throws now: use .fromSelect()",
      "Queries and printing",
    )
  if (databases.pg && start.name === "mergeInto" && (calls("returning") ?? calls("returningAll")))
    report(
      start.call,
      "MERGE ... RETURNING needs PostgreSQL 17: pass the version of your server to pgDialect()",
      "Dialect versions",
    )
  if (/^(?:update|deleteFrom)$/.test(start.name)) {
    const where = calls("where")
    const condition = where?.args[0]
    if (where && condition?.type === "TaggedTemplateExpression") {
      const text = (condition.quasi.quasis as Node[]).map((q) => q.value.raw as string).join("?")
      if (/^\s*(?:true|1\s*=\s*1)\s*$/i.test(text))
        report(
          where.call,
          "a WHERE that filters nothing throws: use .allRows()",
          "Pipeline and plugins",
        )
    }
  }
}

/** The outer `db` inside the callback of its own `transaction()`. */
function outerInstance(
  file: SourceFile,
  base: Node,
  callback: Node | undefined,
  report: Report,
): void {
  if (!callback || !isFunction(callback)) return
  const outer = file.textOf(base)
  const parameter = callback.params[0] as Node | undefined
  if (parameter?.type === "Identifier" && parameter.name === outer) return
  for (const inner of chainsIn(callback.body as Node))
    if (statementStart(inner) && file.textOf(inner.base) === outer)
      report(
        inner.base,
        `"${outer}" inside its own transaction waits for ever on a single connection: use the instance the callback gets`,
        "Drivers and transactions",
      )
}

const READ_AS: Readonly<Record<string, string>> = {
  bigint: "a bigint column is read as a bigint; the driver gave a string or a number",
  bigserial: "a bigserial column is read as a bigint; the driver gave a string or a number",
  date: 'a date column is read as the string "YYYY-MM-DD", not as a Date',
}

function inSchemas(project: Project, databases: Databases, found: Finding[]): void {
  const json = new Map<string, Set<string>>()
  for (const schema of project.schemas()) {
    const listsNamespaces = schema.input !== undefined && propertyOf(schema.input, "schemas")
    for (const table of schema.tables) {
      const report: Report = (node, message, heading) =>
        found.push({ file: table.file, offset: node.start, message, heading })
      if (table.key.includes(".") && !listsNamespaces)
        found.push({
          file: schema.file,
          offset: schema.node.start,
          message: `"${table.key}" needs its namespace in schemas: ["${table.key.split(".")[0]}"]`,
          heading: "Namespaces",
        })
      for (const { property, name, factory = "" } of table.columns) {
        if (Object.hasOwn(READ_AS, factory))
          report(property, READ_AS[factory]!, "Values in and out")
        if (databases.mysql && /^timestamp(?:tz)?$/.test(factory))
          report(
            property,
            `${factory}() is datetime(6) on MySQL: the next migration changes the type of the column`,
            "MySQL, SQLite and SQL Server types",
          )
        if (/^jsonb?$/.test(factory))
          json.set(table.key, (json.get(table.key) ?? new Set()).add(name))
        for (const { links } of chainsIn(property.value as Node))
          for (const link of links)
            if (link.name === "check" && link.args.length > 1)
              report(
                property,
                "the check gets the name given here: a database made before drops the old one and adds it again",
                "Named column checks",
              )
      }
    }
  }
  if (json.size === 0) return
  for (const file of project.files.values())
    for (const chain of chainsIn(file.program)) {
      const table = statementStart(chain)?.args[0]
      const columns = table?.type === "StringLiteral" ? json.get(table.value as string) : undefined
      if (columns) stringified(file, chain, columns, found)
    }
}

/** `JSON.stringify()` written to a JSON column, which encodes the value itself. */
function stringified(
  file: SourceFile,
  chain: Chain,
  columns: ReadonlySet<string>,
  found: Finding[],
): void {
  for (const { name, args } of chain.links) {
    if (name !== "values" && name !== "set") continue
    for (const argument of args)
      walk(argument, (node) => {
        if (node.type !== "ObjectProperty" || !columns.has(keyOf(node) ?? "")) return
        const value = unwrap(node.value as Node)
        if (
          value.type !== "CallExpression" ||
          file.textOf(value.callee as Node) !== "JSON.stringify"
        )
          return
        found.push({
          file,
          offset: value.start,
          message: `"${keyOf(node)}" is a JSON column and encodes the value itself: pass it without JSON.stringify()`,
          heading: "Values in and out",
        })
      })
  }
}
