import type {
  CreateFunctionNode,
  CreateTriggerNode,
  DropFunctionNode,
  DropTriggerNode,
  FunctionArg,
  PlpgsqlStatement,
  StatementBlockNode,
} from "../ast/ddl-nodes.ts"
import { isStatementBlock } from "../ast/ddl-nodes.ts"
import type { ASTNode, ExpressionNode, SelectNode } from "../ast/nodes.ts"
import { assertFeature } from "../dialect/features.ts"
import { InternalError, InvalidDdlError } from "../errors.ts"
import { quoteIdentifier } from "../utils/identifier.ts"
import { quoteStringLiteral, validateDataType, validateFunctionName } from "../utils/security.ts"
import { printBodyTrigger, printDropBodyTrigger } from "./ddl-triggers.ts"
import type { DDLPrinter } from "./ddl.ts"
import { withTextCounts } from "./row-count.ts"

function dollarQuote(text: string): string {
  let tag = "$$"
  for (let i = 0; text.includes(tag); i++) tag = `$sumak${i}$`
  return `${tag}${text}${tag}`
}

/**
 * Emit `CREATE [OR REPLACE] FUNCTION "name"(args) RETURNS type
 * LANGUAGE sql|plpgsql [IMMUTABLE|STABLE] [STRICT] [PARALLEL …]
 * [SECURITY …] AS $$ ... $$`. PostgreSQL only (Phase 1, ADR 005).
 *
 * Body emission:
 *  - `language === "sql"` → `AS $$ SELECT <expr> $$`
 *  - `language === "plpgsql"` → `AS $$ BEGIN RETURN <expr>; END $$`
 *
 * The body's expression flows through this printer's `printExpr` —
 * column refs get identifier-quoted, literal `val(...)` lowers
 * inline, nested typed-function calls round-trip as quoted bare
 * function calls.
 *
 * @internal
 */
export function printCreateFunction(printer: DDLPrinter, node: CreateFunctionNode): string {
  assertFeature(printer.info, "CREATE_FUNCTION")
  validateFunctionName(node.name)
  validateDataType(node.returns)
  if (node.immutable && node.stable) {
    throw new InvalidDdlError(
      `CREATE FUNCTION "${node.name}": IMMUTABLE and STABLE are mutually exclusive — set only one volatility.`,
    )
  }

  const head: string[] = ["CREATE"]
  if (node.orReplace) head.push("OR REPLACE")
  head.push("FUNCTION")
  head.push(printer.qualifiedName(node.name, node.schema))

  const argList = node.args.map((a) => renderFunctionArg(printer, node.name, a)).join(", ")
  const parts: string[] = [`${head.join(" ")}(${argList})`]

  parts.push("RETURNS", node.returns)

  if (node.language !== "sql" && node.language !== "plpgsql") {
    throw new InvalidDdlError(
      `CREATE FUNCTION "${node.name}": language must be "sql" or "plpgsql", got ${JSON.stringify(node.language)}.`,
    )
  }
  parts.push("LANGUAGE", node.language)

  if (node.immutable) parts.push("IMMUTABLE")
  else if (node.stable) parts.push("STABLE")

  if (node.strict) parts.push("STRICT")

  if (node.parallel !== undefined) {
    if (node.parallel !== "safe" && node.parallel !== "restricted" && node.parallel !== "unsafe") {
      throw new InvalidDdlError(
        `CREATE FUNCTION "${node.name}": parallel must be "safe" / "restricted" / "unsafe".`,
      )
    }
    parts.push("PARALLEL", node.parallel)
  }

  if (node.security !== undefined) {
    if (node.security !== "definer" && node.security !== "invoker") {
      throw new InvalidDdlError(
        `CREATE FUNCTION "${node.name}": security must be "definer" or "invoker".`,
      )
    }
    parts.push("SECURITY", node.security === "definer" ? "DEFINER" : "INVOKER")
  }

  parts.push(`AS ${dollarQuote(functionBody(printer, node))}`)
  return parts.join(" ")
}

/** @internal */
export function functionBody(printer: DDLPrinter, node: CreateFunctionNode): string {
  if (node.body.type === "raw_function_body") return node.body.text
  if (isStatementBlock(node.body)) {
    if (node.language !== "plpgsql") {
      throw new InvalidDdlError(
        `CREATE FUNCTION "${node.name}": a statement body needs LANGUAGE plpgsql — ` +
          "call .languagePlpgsql(), or give an expression body for LANGUAGE sql.",
      )
    }
    return ` ${printBlock(printer, node.body)} `
  }
  const body = printer.printExpr(node.body)
  return node.language === "sql" ? ` SELECT ${body} ` : ` BEGIN RETURN ${body}; END `
}

/** `[<<label>>] [DECLARE …] BEGIN … END` — the plpgsql body. */
function printBlock(printer: DDLPrinter, block: StatementBlockNode): string {
  const parts: string[] = []
  if (block.label !== undefined) {
    validateFunctionName(block.label)
    parts.push(`<<${block.label}>>`)
  }
  if (block.declarations !== undefined && block.declarations.length > 0) {
    parts.push("DECLARE")
    for (const d of block.declarations) {
      validateFunctionName(d.name)
      validateDataType(d.dataType)
      const decl: string[] = [quoteIdentifier(d.name, printer.dialect)]
      if (d.constant) decl.push("CONSTANT")
      decl.push(d.dataType)
      if (d.notNull) decl.push("NOT NULL")
      if (d.initial !== undefined) decl.push(":=", printer.printExpr(d.initial))
      parts.push(`${decl.join(" ")};`)
    }
  }
  parts.push("BEGIN")
  parts.push(printStatements(printer, block.statements))
  parts.push("END")
  return parts.join(" ")
}

function printStatements(printer: DDLPrinter, statements: PlpgsqlStatement[]): string {
  return statements.map((s) => printStatement(printer, s)).join(" ")
}

/**
 * Every statement ends in its own semicolon. plpgsql needs one after `END IF`
 * and `END LOOP` too, which is the detail that makes a hand-built string body
 * fail to compile.
 */
function printStatement(printer: DDLPrinter, statement: PlpgsqlStatement): string {
  switch (statement.type) {
    case "plpgsql_return":
      return statement.value === undefined
        ? "RETURN;"
        : `RETURN ${printer.printExpr(statement.value)};`
    case "plpgsql_return_next":
      return `RETURN NEXT ${printer.printExpr(statement.value)};`
    case "plpgsql_return_query":
      return `RETURN QUERY ${printEmbedded(printer, statement.query)};`
    case "plpgsql_assign":
      validateFunctionName(statement.target)
      return `${quoteIdentifier(statement.target, printer.dialect)} := ${printer.printExpr(statement.value)};`
    case "plpgsql_if": {
      const parts: string[] = []
      statement.branches.forEach((branch, i) => {
        parts.push(i === 0 ? "IF" : "ELSIF")
        parts.push(printer.printExpr(branch.condition), "THEN")
        parts.push(printStatements(printer, branch.body))
      })
      if (statement.otherwise !== undefined) {
        parts.push("ELSE", printStatements(printer, statement.otherwise))
      }
      parts.push("END IF;")
      return parts.join(" ")
    }
    case "plpgsql_while":
      return `${label(statement.label)}WHILE ${printer.printExpr(statement.condition)} LOOP ${printStatements(printer, statement.body)} END LOOP;`
    case "plpgsql_for_range": {
      const bounds = [
        printer.printExpr(statement.from),
        "..",
        printer.printExpr(statement.to),
      ].join(" ")
      const by = statement.by === undefined ? "" : ` BY ${printer.printExpr(statement.by)}`
      validateFunctionName(statement.variable)
      return `${label(statement.label)}FOR ${quoteIdentifier(statement.variable, printer.dialect)} IN ${statement.reverse ? "REVERSE " : ""}${bounds}${by} LOOP ${printStatements(printer, statement.body)} END LOOP;`
    }
    case "plpgsql_for_query":
      validateFunctionName(statement.variable)
      return `${label(statement.label)}FOR ${quoteIdentifier(statement.variable, printer.dialect)} IN ${printEmbedded(printer, statement.query)} LOOP ${printStatements(printer, statement.body)} END LOOP;`
    case "plpgsql_loop":
      return `${label(statement.label)}LOOP ${printStatements(printer, statement.body)} END LOOP;`
    case "plpgsql_exit":
      return `EXIT${labelRef(printer, statement.label)}${when(printer, statement.when)};`
    case "plpgsql_continue":
      return `CONTINUE${labelRef(printer, statement.label)}${when(printer, statement.when)};`
    case "plpgsql_raise": {
      const level = statement.level.toUpperCase()
      const parts = [`RAISE ${level} ${quoteStringLiteral(statement.message, printer.dialect)}`]
      if (statement.using !== undefined && statement.using.length > 0) {
        const using = statement.using
          .map((u) => `${u.option} = ${printer.printExpr(u.value)}`)
          .join(", ")
        parts.push(`USING ${using}`)
      }
      return `${parts.join(" ")};`
    }
    case "plpgsql_perform":
      return `PERFORM ${printEmbedded(printer, statement.query)};`
    case "plpgsql_statement":
      return `${printEmbedded(printer, statement.query)};`
    case "plpgsql_block":
      return `${printBlock(printer, statement.block)};`
    case "plpgsql_null":
      return "NULL;"
  }
}

/**
 * Render a statement embedded in a plpgsql body.
 *
 * A parameter is refused rather than emitted: inside `$$ … $$` a `$1` names
 * the function's own argument, so a placeholder from the query builder would
 * silently bind to the wrong thing. Reference the argument or a declared
 * variable by name instead.
 */
function printEmbedded(printer: DDLPrinter, node: ASTNode): string {
  if (!printer.selectPrinter) {
    throw new InternalError(
      "DDLPrinter has no SELECT printer for a statement inside a function body",
    )
  }
  const rendered = withTextCounts(() => printer.selectPrinter!(node as SelectNode))
  if (rendered.params.length > 0) {
    throw new InvalidDdlError(
      "A statement inside a plpgsql body cannot carry parameters — inside $$ … $$ a " +
        "placeholder names the function's own argument. Reference the argument or a " +
        "declared variable by name.",
    )
  }
  return rendered.sql
}

function label(name: string | undefined): string {
  if (name === undefined) return ""
  validateFunctionName(name)
  return `<<${name}>> `
}

function labelRef(printer: DDLPrinter, name: string | undefined): string {
  if (name === undefined) return ""
  validateFunctionName(name)
  return ` ${quoteIdentifier(name, printer.dialect)}`
}

function when(printer: DDLPrinter, condition: ExpressionNode | undefined): string {
  return condition === undefined ? "" : ` WHEN ${printer.printExpr(condition)}`
}

/** Render one entry in the `CREATE FUNCTION` parameter list. */
function renderFunctionArg(printer: DDLPrinter, fnName: string, arg: FunctionArg): string {
  if (!arg.name) {
    throw new InvalidDdlError(
      `CREATE FUNCTION "${fnName}": every argument needs a name (got an empty string).`,
    )
  }
  validateFunctionName(arg.name)
  validateDataType(arg.type)
  const parts: string[] = []
  if (arg.mode !== undefined && arg.mode !== "IN") {
    if (arg.mode !== "OUT" && arg.mode !== "INOUT" && arg.mode !== "VARIADIC") {
      throw new InvalidDdlError(
        `CREATE FUNCTION "${fnName}": argument mode must be IN / OUT / INOUT / VARIADIC, got ${JSON.stringify(arg.mode)}.`,
      )
    }
    parts.push(arg.mode)
  }
  parts.push(quoteIdentifier(arg.name, printer.dialect))
  parts.push(arg.type)
  if (arg.defaultValue !== undefined) {
    parts.push("DEFAULT", printer.printExpr(arg.defaultValue))
  }
  return parts.join(" ")
}

/** @internal */
export function printDropFunction(printer: DDLPrinter, node: DropFunctionNode): string {
  assertFeature(printer.info, "CREATE_FUNCTION")
  validateFunctionName(node.name)
  const parts: string[] = ["DROP FUNCTION"]
  if (node.ifExists) parts.push("IF EXISTS")
  let nameSql = printer.qualifiedName(node.name, node.schema)
  if (node.argTypes !== undefined) {
    for (const t of node.argTypes) validateDataType(t)
    nameSql += `(${node.argTypes.join(", ")})`
  }
  parts.push(nameSql)
  if (node.cascade) parts.push("CASCADE")
  return parts.join(" ")
}

/**
 * Emit `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER "name" <timing>
 * <event>[ OR <event> ...][ OF "col"[, ...]] ON "table"
 * [DEFERRABLE [INITIALLY DEFERRED]] FOR EACH ROW|STATEMENT
 * [WHEN (expr)] EXECUTE FUNCTION "fn"(args)` on PostgreSQL; the other databases take the
 * statements in its place.
 *
 * @internal
 */
export function printCreateTrigger(printer: DDLPrinter, node: CreateTriggerNode): string {
  assertFeature(printer.info, "CREATE_TRIGGER")
  if (printer.dialect === "pg") validateFunctionName(node.name)
  if (!node.table) {
    throw new InvalidDdlError(
      `CREATE TRIGGER "${node.name}": .on(table) is required before compiling.`,
    )
  }
  if (printer.dialect === "pg") {
    if (!node.functionName) {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": .executeFunction(name) is required before compiling.`,
      )
    }
    validateFunctionName(node.functionName)
    if (node.functionSchema !== undefined) {
      validateFunctionName(node.functionSchema)
    }
  }
  if (!node.events || node.events.length === 0) {
    throw new InvalidDdlError(
      `CREATE TRIGGER "${node.name}": at least one event (INSERT / UPDATE / DELETE / TRUNCATE) is required.`,
    )
  }
  if (node.timing !== "BEFORE" && node.timing !== "AFTER" && node.timing !== "INSTEAD OF") {
    throw new InvalidDdlError(
      `CREATE TRIGGER "${node.name}": timing must be BEFORE / AFTER / INSTEAD OF, got ${JSON.stringify(node.timing)}.`,
    )
  }
  if (node.forEach !== "ROW" && node.forEach !== "STATEMENT") {
    throw new InvalidDdlError(
      `CREATE TRIGGER "${node.name}": forEach must be ROW or STATEMENT, got ${JSON.stringify(node.forEach)}.`,
    )
  }
  if (node.updateOf && node.updateOf.length > 0 && !node.events.includes("UPDATE")) {
    throw new InvalidDdlError(
      `CREATE TRIGGER "${node.name}": UPDATE OF column list is only valid with the UPDATE event.`,
    )
  }
  for (const e of node.events) {
    if (e !== "INSERT" && e !== "UPDATE" && e !== "DELETE" && e !== "TRUNCATE") {
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": event must be INSERT / UPDATE / DELETE / TRUNCATE, got ${JSON.stringify(e)}.`,
      )
    }
  }
  if (printer.dialect !== "pg") {
    return printBodyTrigger(node, printer.dialect, printer.info, (part) => {
      const bound = printer.params.length
      const sql = printer.printExpr(part)
      if (printer.params.length === bound) return sql
      throw new InvalidDdlError(
        `CREATE TRIGGER "${node.name}": it binds a value, and a trigger has no parameters; write the value into the SQL text, as sql.lit() does.`,
      )
    })
  }
  if (node.constraint?.deferrable) {
    // PG: `CONSTRAINT TRIGGER` must be AFTER + FOR EACH ROW.
    if (node.timing !== "AFTER") {
      throw new InvalidDdlError(
        `CREATE CONSTRAINT TRIGGER "${node.name}": timing must be AFTER (constraint triggers fire at commit / row time).`,
      )
    }
    if (node.forEach !== "ROW") {
      throw new InvalidDdlError(
        `CREATE CONSTRAINT TRIGGER "${node.name}": granularity must be FOR EACH ROW.`,
      )
    }
  }

  const parts: string[] = ["CREATE"]
  if (node.orReplace) parts.push("OR REPLACE")
  if (node.constraint?.deferrable) parts.push("CONSTRAINT")
  parts.push("TRIGGER", quoteIdentifier(node.name, printer.dialect))

  parts.push(node.timing)
  // events joined by `OR`. For UPDATE-with-columns we attach the
  // `OF col1, col2` suffix to the UPDATE token only.
  const eventTokens = node.events.map((e) => {
    if (e === "UPDATE" && node.updateOf && node.updateOf.length > 0) {
      const cols = node.updateOf.map((c) => quoteIdentifier(c, printer.dialect)).join(", ")
      return `UPDATE OF ${cols}`
    }
    return e
  })
  parts.push(eventTokens.join(" OR "))

  parts.push("ON", printer.qualifiedName(node.table, node.schema))

  if (node.constraint?.deferrable) {
    parts.push("DEFERRABLE")
    if (node.constraint.initiallyDeferred) parts.push("INITIALLY DEFERRED")
  }

  parts.push("FOR EACH", node.forEach)

  if (node.when !== undefined) {
    parts.push("WHEN", `(${printer.printExpr(node.when)})`)
  }

  const fnRef = printer.qualifiedName(node.functionName, node.functionSchema)
  const callArgs = node.functionArgs
    ? node.functionArgs.map((a) => printer.printExpr(a)).join(", ")
    : ""
  parts.push("EXECUTE FUNCTION", `${fnRef}(${callArgs})`)

  return parts.join(" ")
}

/** @internal */
export function printDropTrigger(printer: DDLPrinter, node: DropTriggerNode): string {
  assertFeature(printer.info, "CREATE_TRIGGER")
  if (printer.dialect !== "pg") return printDropBodyTrigger(node, printer.dialect, printer.info)
  validateFunctionName(node.name)
  if (!node.table) {
    throw new InvalidDdlError(
      `DROP TRIGGER "${node.name}": .on(table) is required before compiling.`,
    )
  }
  const parts: string[] = ["DROP TRIGGER"]
  if (node.ifExists) parts.push("IF EXISTS")
  parts.push(quoteIdentifier(node.name, printer.dialect))
  parts.push("ON", printer.qualifiedName(node.table, node.schema))
  if (node.cascade) parts.push("CASCADE")
  return parts.join(" ")
}
