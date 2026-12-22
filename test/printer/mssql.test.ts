import { describe, expect, it } from "vitest"

import { col, eq, lit, param, star } from "../../src/ast/expression.ts"
import type { DeleteNode, InsertNode, SelectNode, UpdateNode } from "../../src/ast/nodes.ts"
import { createSelectNode } from "../../src/ast/nodes.ts"
import { UnsupportedDialectFeatureError } from "../../src/errors.ts"
import { MssqlPrinter } from "../../src/printer/mssql.ts"
import { createDeleteNode, createInsertNode, createUpdateNode } from "../helpers/nodes.ts"

function printer() {
  return new MssqlPrinter()
}

describe("MssqlPrinter", () => {
  describe("SELECT", () => {
    it("prints basic SELECT", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        columns: [col("id"), col("name")],
        from: { type: "table_ref", name: "users" },
      }
      const r = printer().print(node)
      expect(r.sql).toBe("SELECT [id], [name] FROM [users]")
    })

    it("uses square bracket quoting", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        columns: [col("id")],
        from: { type: "table_ref", name: "users" },
      }
      expect(printer().print(node).sql).toBe("SELECT [id] FROM [users]")
    })

    it("uses @p params", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        columns: [star()],
        from: { type: "table_ref", name: "users" },
        where: eq(col("id"), param(0, 42)),
      }
      const r = printer().print(node)
      expect(r.sql).toBe("SELECT * FROM [users] WHERE ([id] = @p0)")
      expect(r.params).toEqual([42])
    })

    it("uses TOP N for LIMIT without OFFSET", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        columns: [star()],
        from: { type: "table_ref", name: "users" },
        limit: lit(10),
      }
      expect(printer().print(node)).toEqual({
        sql: "SELECT TOP (@p0) * FROM [users]",
        params: [10],
      })
    })

    it("uses OFFSET/FETCH for LIMIT with OFFSET", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        columns: [star()],
        from: { type: "table_ref", name: "users" },
        orderBy: [{ expr: col("id"), direction: "ASC" }],
        limit: lit(10),
        offset: lit(20),
      }
      const r = printer().print(node)
      expect(r.sql).toBe(
        "SELECT * FROM [users] ORDER BY [id] ASC OFFSET @p0 ROWS FETCH NEXT @p1 ROWS ONLY",
      )
      expect(r.params).toEqual([20, 10])
    })

    it("uses OFFSET without FETCH when no LIMIT", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        columns: [star()],
        from: { type: "table_ref", name: "users" },
        orderBy: [{ expr: col("id"), direction: "ASC" }],
        offset: lit(5),
      }
      const r = printer().print(node)
      expect(r.sql).toBe("SELECT * FROM [users] ORDER BY [id] ASC OFFSET @p0 ROWS")
      expect(r.params).toEqual([5])
    })

    it("prints FOR UPDATE as table hints", () => {
      const node: SelectNode = {
        ...createSelectNode(),
        columns: [star()],
        from: { type: "table_ref", name: "users" },
        lock: { mode: "UPDATE" },
      }
      expect(printer().print(node).sql).toBe("SELECT * FROM [users] WITH (UPDLOCK, ROWLOCK)")
    })
  })

  describe("INSERT", () => {
    it("prints basic INSERT", () => {
      const node: InsertNode = {
        ...createInsertNode({ type: "table_ref", name: "users" }),
        columns: ["name", "email"],
        values: [[param(0, "Alice"), param(1, "a@b.com")]],
      }
      const r = printer().print(node)
      expect(r.sql).toBe("INSERT INTO [users] ([name], [email]) VALUES (@p0, @p1)")
      expect(r.params).toEqual(["Alice", "a@b.com"])
    })

    it("uses OUTPUT INSERTED for RETURNING *", () => {
      const node: InsertNode = {
        ...createInsertNode({ type: "table_ref", name: "users" }),
        columns: ["name"],
        values: [[param(0, "Alice")]],
        returning: [star()],
      }
      const r = printer().print(node)
      expect(r.sql).toBe("INSERT INTO [users] ([name]) OUTPUT INSERTED.* VALUES (@p0)")
    })

    it("uses OUTPUT INSERTED for RETURNING specific columns", () => {
      const node: InsertNode = {
        ...createInsertNode({ type: "table_ref", name: "users" }),
        columns: ["name"],
        values: [[param(0, "Alice")]],
        returning: [col("id"), col("name")],
      }
      const r = printer().print(node)
      expect(r.sql).toContain("OUTPUT INSERTED.[id], INSERTED.[name]")
    })

    it("needs the unique keys for ON CONFLICT", () => {
      const node: InsertNode = {
        ...createInsertNode({ type: "table_ref", name: "users" }),
        columns: ["name"],
        values: [[param(0, "Alice")]],
        onConflict: { columns: ["name"], action: "nothing" },
      }
      expect(() => printer().print(node)).toThrow("needs the table's unique keys")
    })
  })

  describe("UPDATE", () => {
    it("prints basic UPDATE", () => {
      const node: UpdateNode = {
        ...createUpdateNode({ type: "table_ref", name: "users" }),
        set: [{ column: "name", value: param(0, "Bob") }],
        where: eq(col("id"), param(1, 1)),
      }
      const r = printer().print(node)
      expect(r.sql).toBe("UPDATE [users] SET [name] = @p0 WHERE ([id] = @p1)")
      expect(r.params).toEqual(["Bob", 1])
    })

    it("uses OUTPUT INSERTED for RETURNING", () => {
      const node: UpdateNode = {
        ...createUpdateNode({ type: "table_ref", name: "users" }),
        set: [{ column: "name", value: param(0, "Bob") }],
        returning: [star()],
      }
      const r = printer().print(node)
      expect(r.sql).toContain("OUTPUT INSERTED.*")
    })

    it("UPDATE with OUTPUT + FROM + JOIN emits in MSSQL order (OUTPUT → FROM → JOIN)", () => {
      const node: UpdateNode = {
        ...createUpdateNode({ type: "table_ref", name: "users" }),
        set: [{ column: "name", value: param(0, "Bob") }],
        returning: [col("id")],
        from: { type: "table_ref", name: "orders" },
        joins: [
          {
            type: "join",
            joinType: "INNER",
            table: { type: "table_ref", name: "items" },
            on: eq(col("id"), col("oid")),
          },
        ],
        where: eq(col("id"), param(1, 1)),
      }
      const r = printer().print(node)
      const outputIdx = r.sql.indexOf("OUTPUT")
      const fromIdx = r.sql.indexOf("FROM")
      const joinIdx = r.sql.indexOf("INNER JOIN")
      const whereIdx = r.sql.indexOf("WHERE")
      expect(outputIdx).toBeGreaterThan(-1)
      expect(outputIdx).toBeLessThan(fromIdx)
      expect(fromIdx).toBeLessThan(joinIdx)
      expect(joinIdx).toBeLessThan(whereIdx)
    })

    it("IN with empty array uses `(1=0)` on MSSQL (not `FALSE`)", () => {
      const node = {
        ...createUpdateNode({ type: "table_ref", name: "users" }),
        set: [{ column: "name", value: param(0, "Bob") }],
        where: {
          type: "in" as const,
          expr: col("id"),
          values: [],
          negated: false,
        },
      }
      const r = printer().print(node)
      expect(r.sql).toContain("(1=0)")
      expect(r.sql).not.toContain("FALSE")
    })
  })

  describe("DELETE", () => {
    it("prints basic DELETE", () => {
      const node: DeleteNode = {
        ...createDeleteNode({ type: "table_ref", name: "users" }),
        where: eq(col("id"), param(0, 1)),
      }
      const r = printer().print(node)
      expect(r.sql).toBe("DELETE FROM [users] WHERE ([id] = @p0)")
      expect(r.params).toEqual([1])
    })

    it("uses OUTPUT DELETED for RETURNING", () => {
      const node: DeleteNode = {
        ...createDeleteNode({ type: "table_ref", name: "users" }),
        returning: [star()],
        where: eq(col("id"), param(0, 1)),
      }
      const r = printer().print(node)
      expect(r.sql).toContain("OUTPUT DELETED.*")
    })

    it("uses OUTPUT DELETED for specific columns", () => {
      const node: DeleteNode = {
        ...createDeleteNode({ type: "table_ref", name: "users" }),
        returning: [col("id")],
        where: eq(col("id"), param(0, 1)),
      }
      const r = printer().print(node)
      expect(r.sql).toContain("OUTPUT DELETED.[id]")
    })
  })

  describe("OUTPUT — explicit pseudo-table prefix", () => {
    // SQL Server's UPDATE OUTPUT can project both the pre-image
    // (DELETED) and post-image (INSERTED) of the row. The printer's
    // auto-prefix picks INSERTED for UPDATE; explicit `col("id",
    // "DELETED")` lets the user opt into the pre-image column without
    // the auto-prefix double-wrapping it.
    it("UPDATE OUTPUT can mix INSERTED and DELETED columns", () => {
      const node: UpdateNode = {
        ...createUpdateNode({ type: "table_ref", name: "users" }),
        set: [{ column: "name", value: param(0, "Bob") }],
        returning: [
          col("id"), // bare → INSERTED.[id]
          col("name", "DELETED"), // explicit DELETED.name
        ],
        where: eq(col("id"), param(1, 1)),
      }
      const r = printer().print(node)
      expect(r.sql).toContain("OUTPUT INSERTED.[id], [DELETED].[name]")
      // Crucially: no triple-qualified `INSERTED.[DELETED].[name]`.
      expect(r.sql).not.toContain("INSERTED.[DELETED]")
    })

    it("INSERT OUTPUT respects explicit INSERTED qualifier (no double prefix)", () => {
      const node: InsertNode = {
        ...createInsertNode({ type: "table_ref", name: "users" }),
        columns: ["name"],
        values: [[param(0, "Alice")]],
        returning: [col("id", "INSERTED")],
      }
      const r = printer().print(node)
      expect(r.sql).toContain("OUTPUT [INSERTED].[id]")
      expect(r.sql).not.toContain("INSERTED.[INSERTED]")
    })

    it("DELETE OUTPUT respects explicit DELETED qualifier (no double prefix)", () => {
      const node: DeleteNode = {
        ...createDeleteNode({ type: "table_ref", name: "users" }),
        returning: [col("id", "DELETED")],
        where: eq(col("id"), param(0, 1)),
      }
      const r = printer().print(node)
      expect(r.sql).toContain("OUTPUT [DELETED].[id]")
      expect(r.sql).not.toContain("DELETED.[DELETED]")
    })
  })

  describe("OUTPUT — column refs inside expressions", () => {
    const sum = {
      type: "binary_op" as const,
      op: "+",
      left: col("age"),
      right: param(1, 1),
    }

    it("prefixes the column ref, not the expression; params get no prefix", () => {
      const node: UpdateNode = {
        ...createUpdateNode({ type: "table_ref", name: "users" }),
        set: [{ column: "name", value: param(0, "Bob") }],
        returning: [{ type: "aliased_expr", expr: sum, alias: "next" }],
        where: eq(col("id"), param(2, 1)),
      }
      expect(printer().print(node).sql).toBe(
        "UPDATE [users] SET [name] = @p0 OUTPUT (INSERTED.[age] + @p1) AS [next] WHERE ([id] = @p2)",
      )
    })

    it("DELETE uses DELETED, a literal gets no prefix", () => {
      const node: DeleteNode = {
        ...createDeleteNode({ type: "table_ref", name: "users" }),
        returning: [sum, lit(7)],
        where: eq(col("id"), param(0, 1)),
      }
      expect(printer().print(node).sql).toBe(
        "DELETE FROM [users] OUTPUT (DELETED.[age] + @p0), 7 WHERE ([id] = @p1)",
      )
    })

    it("drops the target qualifier, keeps the qualifier of a joined table", () => {
      const node: UpdateNode = {
        ...createUpdateNode({ type: "table_ref", name: "users" }),
        set: [{ column: "name", value: param(0, "Bob") }],
        returning: [col("id", "users"), col("title", "p")],
        from: { type: "table_ref", name: "posts", alias: "p" },
        where: eq(col("id", "users"), col("user_id", "p")),
      }
      expect(printer().print(node).sql).toBe(
        "UPDATE [users] SET [name] = @p0 OUTPUT INSERTED.[id], [p].[title] FROM [posts] AS [p] WHERE ([users].[id] = [p].[user_id])",
      )
    })

    it("a subquery inside OUTPUT keeps its own columns unprefixed", () => {
      const inner: SelectNode = {
        ...createSelectNode(),
        columns: [col("id")],
        from: { type: "table_ref", name: "posts" },
      }
      const node: InsertNode = {
        ...createInsertNode({ type: "table_ref", name: "users" }),
        columns: ["name"],
        values: [[param(0, "Alice")]],
        returning: [{ type: "subquery", query: inner }],
      }
      expect(printer().print(node).sql).toBe(
        "INSERT INTO [users] ([name]) OUTPUT (SELECT [id] FROM [posts]) VALUES (@p0)",
      )
    })

    it("MERGE OUTPUT prefixes the target and leaves the source alias", () => {
      const node = {
        type: "merge" as const,
        target: { type: "table_ref" as const, name: "users" },
        source: { type: "table_ref" as const, name: "staging" },
        sourceAlias: "s",
        on: eq(col("email", "s"), col("email", "users")),
        whens: [{ type: "matched" as const, action: "delete" as const }],
        returning: [col("id", "users"), { ...sum, right: col("age", "s") }],
        ctes: [],
      }
      expect(printer().print(node).sql).toBe(
        "MERGE INTO [users] USING [staging] AS [s] ON ([s].[email] = [users].[email]) WHEN MATCHED THEN DELETE OUTPUT INSERTED.[id], (INSERTED.[age] + [s].[age]);",
      )
    })
  })

  it("a boolean literal is a condition where one is needed and a bit elsewhere", () => {
    const node: SelectNode = {
      ...createSelectNode(),
      columns: [
        {
          type: "case",
          whens: [{ condition: lit(true), result: lit(true) }],
          else_: lit(false),
        },
        {
          type: "case",
          operand: col("active"),
          whens: [{ condition: lit(true), result: param(0, 1) }],
        },
      ],
      from: { type: "table_ref", name: "users" },
      joins: [
        {
          type: "join",
          joinType: "INNER",
          table: { type: "table_ref", name: "posts" },
          on: lit(true),
        },
      ],
      where: {
        type: "binary_op",
        op: "AND",
        left: { type: "unary_op", op: "NOT", operand: lit(false), position: "prefix" },
        right: eq(col("active"), lit(true)),
      },
      having: lit(false),
    }
    expect(printer().print(node).sql).toBe(
      "SELECT CASE WHEN (1=1) THEN 1 ELSE 0 END, CASE [active] WHEN 1 THEN @p0 END FROM [users] INNER JOIN [posts] ON (1=1) WHERE ((NOT (1=0)) AND ([active] = 1)) HAVING (1=0)",
    )
  })
})

describe("MSSQL OUTPUT clause handles qualified star", () => {
  const printer = new MssqlPrinter()

  it("INSERT … OUTPUT INSERTED.* for bare star", () => {
    const node: InsertNode = {
      ...createInsertNode({ type: "table_ref", name: "users" }),
      columns: ["name"],
      values: [[param(0, "Alice")]],
      returning: [star()],
    }
    const r = printer.print(node)
    expect(r.sql).toContain("OUTPUT INSERTED.*")
    expect(r.sql).not.toContain('INSERTED."')
  })

  it("INSERT … OUTPUT INSERTED.[users].* for table-qualified star", () => {
    const node: InsertNode = {
      ...createInsertNode({ type: "table_ref", name: "users" }),
      columns: ["name"],
      values: [[param(0, "Alice")]],
      returning: [{ type: "star", table: "users" }],
    }
    const r = printer.print(node)
    // MSSQL pseudo-tables (INSERTED/DELETED) cannot be
    // qualified by a base table name — three-part `INSERTED.<tbl>.*`
    // is a SQL Server parse error. Drop the caller's qualifier.
    expect(r.sql).toContain("OUTPUT INSERTED.*")
    expect(r.sql).not.toContain("INSERTED.[users].*")
  })

  it("DELETE … OUTPUT DELETED.* for table-qualified star", () => {
    const node: DeleteNode = {
      ...createDeleteNode({ type: "table_ref", name: "users" }),
      returning: [{ type: "star", table: "users" }],
      where: eq(col("id"), param(0, 1)),
    }
    const r = printer.print(node)
    expect(r.sql).toContain("OUTPUT DELETED.*")
    expect(r.sql).not.toContain("DELETED.[users].*")
  })

  it("INSERT OUTPUT with non-star column nodes still prefixes correctly", () => {
    const node: InsertNode = {
      ...createInsertNode({ type: "table_ref", name: "users" }),
      columns: ["name"],
      values: [[param(0, "Alice")]],
      returning: [col("id"), col("name")],
    }
    const r = printer.print(node)
    expect(r.sql).toContain("INSERTED.[id]")
    expect(r.sql).toContain("INSERTED.[name]")
  })
})

describe("MSSQL UPDATE/DELETE with LIMIT/ORDER BY", () => {
  it("UPDATE with limit goes through a CTE with TOP", () => {
    const upd: UpdateNode = {
      ...createUpdateNode({ type: "table_ref", name: "t" }),
      set: [{ column: "c", value: { type: "literal", value: 1 } }],
      limit: { type: "literal", value: 10 },
    }
    expect(new MssqlPrinter().print(upd).sql).toBe(
      "WITH [sumak_rows] AS (SELECT TOP (@p0) * FROM [t]) UPDATE [sumak_rows] SET [c] = 1",
    )
  })

  it("DELETE with orderBy and no limit throws UnsupportedDialectFeatureError", () => {
    const del: DeleteNode = {
      ...createDeleteNode({ type: "table_ref", name: "t" }),
      orderBy: [
        {
          expr: { type: "column_ref", column: "id" },
          direction: "ASC",
        },
      ],
    }
    expect(() => new MssqlPrinter().print(del)).toThrow(UnsupportedDialectFeatureError)
  })

  it("UPDATE without limit/orderBy still works", () => {
    const upd: UpdateNode = {
      ...createUpdateNode({ type: "table_ref", name: "t" }),
      set: [{ column: "c", value: { type: "literal", value: 1 } }],
    }
    const r = new MssqlPrinter().print(upd)
    expect(r.sql).toBe("UPDATE [t] SET [c] = 1")
  })
})

describe("MSSQL OUTPUT drops table qualifier on star (pseudo-tables only)", () => {
  it("INSERT ... RETURNING star('orders') → OUTPUT INSERTED.*", () => {
    const node: InsertNode = {
      ...createInsertNode({ type: "table_ref", name: "orders" }),
      columns: ["name"],
      values: [[{ type: "literal", value: "x" }]],
      returning: [{ type: "star", table: "orders" }],
    }
    const r = new MssqlPrinter().print(node)
    expect(r.sql).toContain("OUTPUT INSERTED.*")
    expect(r.sql).not.toContain("INSERTED.[orders].*")
  })

  it("bare RETURNING * → OUTPUT INSERTED.*", () => {
    const node: InsertNode = {
      ...createInsertNode({ type: "table_ref", name: "orders" }),
      columns: ["name"],
      values: [[{ type: "literal", value: "x" }]],
      returning: [{ type: "star" }],
    }
    const r = new MssqlPrinter().print(node)
    expect(r.sql).toContain("OUTPUT INSERTED.*")
  })
})
