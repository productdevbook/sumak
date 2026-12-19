import { describe, expect, it } from "vitest"

import * as ddlEntry from "../../src/ddl.ts"
import * as mainEntry from "../../src/index.ts"
import { generateSchemaCode } from "../../src/introspect/generate.ts"
import type { IntrospectedSchema } from "../../src/introspect/types.ts"

describe("generateSchemaCode", () => {
  it("emits a single-table tables object", () => {
    const schema: IntrospectedSchema = {
      dialect: "pg",
      tables: [
        {
          name: "users",
          columns: [
            {
              name: "id",
              dataType: "serial",
              nullable: false,
              isPrimaryKey: true,
              isUnique: false,
            },
            {
              name: "name",
              dataType: "text",
              nullable: false,
              isPrimaryKey: false,
              isUnique: false,
            },
            {
              name: "email",
              dataType: "text",
              nullable: true,
              isPrimaryKey: false,
              isUnique: true,
            },
          ],
        },
      ],
    }
    const code = generateSchemaCode(schema)
    expect(code).toContain(`import { serial, text } from "sumak"`)
    expect(code).toContain(`id: serial().primaryKey()`)
    expect(code).toContain(`name: text().notNull()`)
    expect(code).toContain(`email: text().unique()`)
    expect(code).toContain("export const tables")
  })

  it("emits foreign keys as .references(...)", () => {
    const schema: IntrospectedSchema = {
      dialect: "pg",
      tables: [
        {
          name: "posts",
          columns: [
            {
              name: "id",
              dataType: "serial",
              nullable: false,
              isPrimaryKey: true,
              isUnique: false,
            },
            {
              name: "user_id",
              dataType: "integer",
              nullable: false,
              isPrimaryKey: false,
              isUnique: false,
              references: { table: "users", column: "id", onDelete: "CASCADE" },
            },
          ],
        },
      ],
    }
    const code = generateSchemaCode(schema)
    expect(code).toContain(`.references("users", "id")`)
    expect(code).toContain(`.onDelete("CASCADE")`)
  })

  it("quotes non-identifier column names", () => {
    const schema: IntrospectedSchema = {
      dialect: "pg",
      tables: [
        {
          name: "foo",
          columns: [
            {
              name: "has-hyphen",
              dataType: "text",
              nullable: false,
              isPrimaryKey: false,
              isUnique: false,
            },
          ],
        },
      ],
    }
    const code = generateSchemaCode(schema)
    expect(code).toContain(`"has-hyphen": text().notNull()`)
  })

  it("supports custom varName + no-import mode", () => {
    const schema: IntrospectedSchema = {
      dialect: "pg",
      tables: [
        {
          name: "t",
          columns: [
            {
              name: "id",
              dataType: "serial",
              nullable: false,
              isPrimaryKey: true,
              isUnique: false,
            },
          ],
        },
      ],
    }
    const code = generateSchemaCode(schema, {
      varName: "mySchema",
      includeImport: false,
    })
    expect(code).not.toContain("import")
    expect(code).toContain("export const mySchema")
  })

  it("produces lexicographically sorted factory imports", () => {
    const schema: IntrospectedSchema = {
      dialect: "pg",
      tables: [
        {
          name: "t",
          columns: [
            {
              name: "a",
              dataType: "text",
              nullable: false,
              isPrimaryKey: false,
              isUnique: false,
            },
            {
              name: "b",
              dataType: "serial",
              nullable: false,
              isPrimaryKey: true,
              isUnique: false,
            },
            {
              name: "c",
              dataType: "integer",
              nullable: true,
              isPrimaryKey: false,
              isUnique: false,
            },
          ],
        },
      ],
    }
    const code = generateSchemaCode(schema)
    const imports = code.match(/import \{ ([^}]+) \}/)![1]!
    const names = imports.split(",").map((s) => s.trim())
    const sorted = [...names].sort()
    expect(names).toEqual(sorted)
  })

  describe("DEFAULT", () => {
    type Dialect = IntrospectedSchema["dialect"]
    const render = (
      dialect: Dialect,
      dataType: string,
      defaultExpression: string,
      nullable = false,
    ): string => {
      const schema: IntrospectedSchema = {
        dialect,
        tables: [
          {
            name: "t",
            columns: [
              {
                name: "c",
                dataType,
                nullable,
                isPrimaryKey: false,
                isUnique: false,
                defaultExpression,
              },
            ],
          },
        ],
      }
      return generateSchemaCode(schema)
    }

    it.each([
      ["pg", "integer", "42", ".defaultTo(42)"],
      ["pg", "integer", "'-1'::integer", ".defaultTo(-1)"],
      ["pg", "doublePrecision", "0.5", ".defaultTo(0.5)"],
      ["pg", "boolean", "true", ".defaultTo(true)"],
      ["pg", "boolean", "false", ".defaultTo(false)"],
      ["pg", "text", "'x'::text", '.defaultTo("x")'],
      ["pg", "text", "'it''s'::text", '.defaultTo("it\'s")'],
      ["pg", "varchar", "'x'::character varying", '.defaultTo("x")'],
      ["pg", "char", "'x'::bpchar", '.defaultTo("x")'],
      ["pg", "date", "'2020-01-01'::date", '.defaultTo("2020-01-01")'],
      ["pg", "text", "''::text", '.defaultTo("")'],
      ["sqlite", "text", "'abc'", '.defaultTo("abc")'],
      ["sqlite", "integer", "0", ".defaultTo(0)"],
      ["sqlite", "boolean", "1", ".defaultTo(true)"],
      ["mysql", "integer", "7", ".defaultTo(7)"],
      ["mysql", "text", "hello", '.defaultTo("hello")'],
      ["mysql", "varchar", "", null],
      ["mssql", "integer", "((0))", ".defaultTo(0)"],
      ["mssql", "boolean", "((1))", ".defaultTo(true)"],
      ["mssql", "varchar", "('a(b')", '.defaultTo("a(b")'],
      ["mssql", "varchar", "(N'abc')", '.defaultTo("abc")'],
    ] as const)("%s %s %s literal", (dialect, type, raw, expected) => {
      const code = render(dialect, type, raw)
      if (expected === null) {
        expect(code).toContain("// TODO: DEFAULT")
      } else {
        expect(code).toContain(`c: ${type}().notNull()${expected},`)
        expect(code).not.toContain("TODO")
      }
    })

    it("maps NULL to defaultTo(null) on a nullable column", () => {
      expect(render("pg", "text", "NULL::text", true)).toContain("text().defaultTo(null),")
      expect(render("mssql", "integer", "(NULL)", true)).toContain("integer().defaultTo(null),")
    })

    it("keeps the TODO for NULL on a NOT NULL column", () => {
      expect(render("pg", "text", "NULL::text")).toContain("// TODO: DEFAULT NULL::text")
    })

    it.each([
      ["pg", "timestamptz", "now()"],
      ["pg", "timestamp", "CURRENT_TIMESTAMP"],
      ["pg", "timestamp", "CURRENT_TIMESTAMP(3)"],
      ["pg", "date", "CURRENT_DATE"],
      ["pg", "uuid", "gen_random_uuid()"],
      ["sqlite", "text", "CURRENT_TIMESTAMP"],
      ["sqlite", "text", "(CURRENT_TIMESTAMP)"],
      ["mysql", "timestamp", "CURRENT_TIMESTAMP"],
      ["mysql", "timestamp", "current_timestamp(6)"],
      ["mssql", "timestamp", "(getdate())"],
      ["mssql", "uuid", "(newid())"],
    ] as const)("%s %s %s becomes a sql expression default", (dialect, type, raw) => {
      const code = render(dialect, type, raw)
      const text = raw.replace(/^\((.*)\)$/, "$1")
      expect(code).toContain(`c: ${type}().notNull().defaultTo(sql\`${text}\`),`)
      expect(code).toMatch(/^import \{ [^}]*\bsql\b[^}]* \} from "sumak"$/m)
      expect(code).not.toContain("TODO")
    })

    it("does not import sql when no expression default is used", () => {
      expect(render("pg", "integer", "1")).not.toMatch(/import \{[^}]*\bsql\b/)
    })

    it.each([
      ["pg", "timestamptz", "timezone('utc'::text, now())"],
      ["pg", "jsonb", "'{}'::jsonb"],
      ["pg", "text", "'a'::text || 'b'::text"],
      ["pg", "status_enum", "'active'::status_enum"],
      ["pg", "integer", "(1 + 1)"],
      ["sqlite", "text", "datetime('now')"],
      ["mysql", "text", "'quoted'"],
      ["mysql", "text", "CURRENT_TIMESTAMP"],
      ["mssql", "integer", "(abs((1)))"],
    ] as const)("%s %s %s stays a TODO", (dialect, type, raw) => {
      const code = render(dialect, type, raw)
      expect(code).toContain(`c: ${type}().notNull(), // TODO: DEFAULT ${raw}`)
      expect(code).not.toContain("defaultTo")
    })

    it("skips the default on serial columns without a TODO", () => {
      const code = render("pg", "serial", "nextval('t_id_seq'::regclass)")
      expect(code).not.toContain("TODO")
      expect(code).not.toContain("defaultTo")
    })
  })

  describe("table-level constraints", () => {
    const col = (name: string, dataType: string, isPrimaryKey = false) => ({
      name,
      dataType,
      nullable: false,
      isPrimaryKey,
      isUnique: false,
    })

    it("emits a composite primary key and checks through defineTable", () => {
      const schema: IntrospectedSchema = {
        dialect: "pg",
        tables: [
          {
            name: "order_items",
            columns: [
              col("order_id", "integer", true),
              col("sku", "text", true),
              col("qty", "integer"),
            ],
            constraints: {
              primaryKey: { name: "order_items_pkey", columns: ["order_id", "sku"] },
              checks: [{ name: "ck_qty", expression: "qty > 0" }, { expression: "sku <> ''" }],
            },
          },
        ],
      }
      const code = generateSchemaCode(schema, { casing: "none" })
      expect(code).toContain(`import { defineTable, integer, text } from "sumak"`)
      expect(code).toContain(`order_items: defineTable("order_items", {`)
      expect(code).toContain("order_id: integer().notNull(),")
      expect(code).not.toContain(".primaryKey()")
      expect(code).toContain(
        `primaryKey: { name: "order_items_pkey", columns: ["order_id", "sku"] },`,
      )
      expect(code).toContain(`{ name: "ck_qty", expression: "qty > 0" },`)
      expect(code).toContain(`{ expression: "sku <> ''" },`)
      expect(code).not.toContain("TODO")
    })

    it("emits an unnamed composite primary key as a bare column list", () => {
      const schema: IntrospectedSchema = {
        dialect: "sqlite",
        tables: [
          {
            name: "t",
            columns: [col("a", "integer"), col("b", "integer")],
            constraints: { primaryKey: { columns: ["a", "b"] } },
          },
        ],
      }
      expect(generateSchemaCode(schema)).toContain('primaryKey: ["a", "b"],')
    })

    it("keeps the plain object form when a single-column PK is the only constraint", () => {
      const schema: IntrospectedSchema = {
        dialect: "pg",
        tables: [
          {
            name: "t",
            columns: [col("id", "serial", true)],
            constraints: { primaryKey: { columns: ["id"] } },
          },
        ],
      }
      const code = generateSchemaCode(schema)
      expect(code).toContain("t: {")
      expect(code).toContain("id: serial().primaryKey()")
      expect(code).not.toContain("defineTable")
    })
  })
})

describe("generateSchemaCode — schema objects", () => {
  const col = (name: string, dataType: string, extra: object = {}) => ({
    name,
    dataType,
    nullable: false,
    isPrimaryKey: false,
    isUnique: false,
    ...extra,
  })
  const schema: IntrospectedSchema = {
    dialect: "pg",
    tables: [
      {
        name: "orders",
        columns: [
          col("id", "serial", { isPrimaryKey: true }),
          col("status", "order_status", {
            enumName: "order_status",
            defaultExpression: "'new'::order_status",
          }),
          col("owner", "text"),
        ],
      },
    ],
    enums: [{ name: "order_status", values: ["new", "done"] }],
    views: [{ name: "open_orders", definition: "SELECT id FROM orders" }],
    functions: [
      {
        name: "me",
        args: [{ name: "a", type: "integer", default: "1", mode: "INOUT" }],
        returns: "text",
        language: "plpgsql",
        body: "BEGIN RETURN `x${1}\\n`; END",
        volatility: "stable",
        security: "definer",
      },
    ],
    triggers: [
      {
        name: "trg",
        table: "orders",
        timing: "BEFORE",
        events: ["INSERT", "UPDATE"],
        updateOf: ["owner"],
        forEach: "ROW",
        when: "new.owner IS NOT NULL",
        functionName: "me",
        functionArgs: ["a"],
      },
    ],
    rls: { orders: "force" },
    policies: [
      {
        name: "p",
        table: "orders",
        command: "SELECT",
        permissive: false,
        roles: ["app"],
        using: "owner = current_user",
        withCheck: "true",
      },
      { name: "q", table: "nope", command: "ALL", permissive: true, roles: [] },
    ],
  }

  it("emits a defineSchema module with enums as namedEnum constants", () => {
    const code = generateSchemaCode(schema)
    expect(code).toContain('import { defineSchema, namedEnum, serial, sql, text } from "sumak"')
    expect(code).toContain('import { arg, createFunction } from "sumak/ddl"')
    for (const [, names, entry] of code.matchAll(/^import \{ (.+) \} from "(.+)"$/gm)) {
      const exported = entry === "sumak/ddl" ? ddlEntry : mainEntry
      for (const name of names!.split(", "))
        expect(exported, `${name} from ${entry}`).toHaveProperty(name)
    }
    expect(code).toContain('const order_statusEnum = namedEnum("order_status", ["new","done"])')
    expect(code).toContain("export const schema = defineSchema({")
    expect(code).toContain('status: order_statusEnum.column().notNull().defaultTo("new"),')
    expect(code).toContain("enums: [order_statusEnum],")
    expect(code).toContain('.rls({ orders: "force" })')
  })

  it("chains views, functions, triggers, rls and policies after the tables", () => {
    const code = generateSchemaCode(schema)
    const order = [".functions(", ".views(", ".triggers(", ".rls(", ".policies("].map((m) =>
      code.indexOf(m),
    )
    expect(order.every((i) => i > code.indexOf("})\n  .functions("))).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(code).toContain(".triggers(({ createTrigger }) => [")
    expect(code).toContain(".policies(({ createPolicy }) => [")
    expect(code).toContain('.executeFunction("me", "a")')
  })

  it("emits catalog SQL through sql templates and rawBody, escaping template syntax", () => {
    const code = generateSchemaCode(schema)
    expect(code).toContain("open_orders: fromSql(sql`SELECT id FROM orders`),")
    expect(code).toContain('.args({ a: arg("integer", { default: sql`1`, mode: "INOUT" }) })')
    expect(code).toContain(".languagePlpgsql()")
    expect(code).toContain(".stable()")
    expect(code).toContain('.security("definer")')
    expect(code).toContain(".rawBody(`BEGIN RETURN \\`x\\${1}\\\\n\\`; END`)")
    expect(code).toContain('.withEvents(["INSERT","UPDATE"], { updateOf: ["owner"] })')
    expect(code).toContain(".when(sql`new.owner IS NOT NULL`)")
    expect(code).toContain('.executeFunction("me", "a")')
    expect(code).toContain(".restrictive()")
    expect(code).toContain('.for("SELECT")')
    expect(code).toContain('.to("app")')
    expect(code).toContain(".using(sql`owner = current_user`)")
    expect(code).toContain(".withCheck(sql`true`)")
  })

  it("leaves out a policy whose table has no row level security and says so", () => {
    const code = generateSchemaCode(schema)
    expect(code).not.toContain('createPolicy("q")')
    expect(code).toContain(
      '// TODO: policy "q" on "nope" left out: row level security is not enabled on the table',
    )
  })

  it("emits the chained form exactly", () => {
    const col = (name: string, dataType: string, extra: object = {}) => ({
      name,
      dataType,
      nullable: false,
      isPrimaryKey: false,
      isUnique: false,
      ...extra,
    })
    const code = generateSchemaCode({
      dialect: "pg",
      tables: [
        {
          name: "orders",
          columns: [col("id", "serial", { isPrimaryKey: true }), col("owner", "text")],
        },
      ],
      views: [{ name: "open_orders", definition: "SELECT id FROM orders" }],
      functions: [
        {
          name: "me",
          args: [],
          returns: "trigger",
          language: "plpgsql",
          body: "BEGIN RETURN NEW; END",
        },
      ],
      triggers: [
        {
          name: "trg",
          table: "orders",
          timing: "BEFORE",
          events: ["INSERT"],
          forEach: "ROW",
          functionName: "me",
        },
        {
          name: "ext",
          table: "orders",
          timing: "AFTER",
          events: ["DELETE"],
          forEach: "STATEMENT",
          functionName: "audit",
          functionSchema: "tools",
        },
        {
          name: "gone",
          table: "nope",
          timing: "AFTER",
          events: ["DELETE"],
          forEach: "ROW",
          functionName: "me",
        },
      ],
      rls: { orders: "enable" },
    })
    expect(code).toBe(
      [
        'import { defineSchema, serial, sql, text } from "sumak"',
        'import { createFunction } from "sumak/ddl"',
        "",
        "export const schema = defineSchema({",
        "  tables: {",
        "    orders: {",
        "      id: serial().primaryKey(),",
        "      owner: text().notNull(),",
        "    },",
        "  },",
        "})",
        "  .functions(() => ({",
        '    me: createFunction("me")',
        '      .returns("trigger")',
        "      .languagePlpgsql()",
        "      .rawBody(`BEGIN RETURN NEW; END`)",
        "      .build(),",
        "  }))",
        "  .views(({ fromSql }) => ({",
        "    open_orders: fromSql(sql`SELECT id FROM orders`),",
        "  }))",
        "  .triggers(({ createTrigger }) => [",
        '    createTrigger("trg")',
        '      .on("orders")',
        '      .before("INSERT")',
        "      .forEachRow()",
        '      .executeFunction("me")',
        "      .build(),",
        '    createTrigger("ext")',
        '      .on("orders")',
        '      .after("DELETE")',
        "      .forEachStatement()",
        '      .executeFunction({ name: "audit", schema: "tools" })',
        "      .build(),",
        "  ])",
        '  // TODO: trigger "gone" on "nope" left out: it is not a table of this schema',
        '  .rls({ orders: "enable" })',
        "",
      ].join("\n"),
    )
  })

  it("keeps the plain tables output when there are no schema objects", () => {
    const code = generateSchemaCode({ dialect: "pg", tables: schema.tables, enums: [], views: [] })
    expect(code).toContain("export const tables = {")
    expect(code).not.toContain("defineSchema")
  })
})
