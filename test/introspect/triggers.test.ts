import { describe, expect, it } from "vitest"

import { generateSchemaCode } from "../../src/introspect/generate.ts"
import { introspectMssql } from "../../src/introspect/mssql.ts"
import { introspectMysql } from "../../src/introspect/mysql.ts"
import { parseTrigger, sameTrigger } from "../../src/introspect/triggers.ts"
import { mockDriver } from "../helpers/driver.ts"

describe("parseTrigger", () => {
  it("reads every clause of SQLite", () => {
    expect(
      parseTrigger(
        `CREATE TEMP TRIGGER IF NOT EXISTS main."t r" AFTER UPDATE OF title, "a ""b"" c" ON posts
         FOR EACH ROW WHEN (NEW.n > 1) BEGIN -- why
           UPDATE a SET n = CASE WHEN 1 THEN 2 END; DELETE FROM b;
         END`,
        "sqlite",
      ),
    ).toEqual({
      timing: "AFTER",
      events: ["UPDATE"],
      updateOf: ["title", 'a "b" c'],
      when: "NEW.n > 1",
      body: "-- why\n           UPDATE a SET n = CASE WHEN 1 THEN 2 END; DELETE FROM b;",
      options: [],
    })
  })

  it("reads the short form of SQLite, which is BEFORE", () => {
    const parsed = parseTrigger("create trigger t delete on a begin select 1; end", "sqlite")
    expect(parsed).toMatchObject({ timing: "BEFORE", events: ["DELETE"], body: "select 1;" })
  })

  it("keeps parentheses that do not hold the whole condition", () => {
    const parsed = parseTrigger(
      "CREATE TRIGGER t AFTER INSERT ON a WHEN (NEW.a) = (NEW.b) BEGIN SELECT 1; END",
      "sqlite",
    )
    expect(parsed?.when).toBe("(NEW.a) = (NEW.b)")
  })

  it("reads MySQL and MariaDB, with a block and without", () => {
    const head = "CREATE DEFINER=`root`@`%` TRIGGER `t` BEFORE INSERT ON `a` FOR EACH ROW"
    const body = "SET NEW.n = 1"
    expect(parseTrigger(`${head} FOLLOWS other ${body}`, "mysql")?.body).toBe(body)
    expect(parseTrigger(`${head} BEGIN ${body}; END`, "mysql")?.body).toBe(`${body};`)
    expect(parseTrigger(`${head} l: BEGIN ${body}; END l`, "mysql")?.body).toBe(
      `l: BEGIN ${body}; END l`,
    )
    expect(
      parseTrigger(
        `CREATE TRIGGER t AFTER INSERT OR UPDATE OF a, b OR DELETE ON x FOR EACH ROW ${body}`,
        "mysql",
      ),
    ).toMatchObject({ events: ["INSERT", "UPDATE", "DELETE"], updateOf: ["a", "b"] })
  })

  it("reads SQL Server and what a schema cannot declare", () => {
    expect(
      parseTrigger(
        "CREATE OR ALTER TRIGGER [dbo].[t] ON [dbo].[a] WITH EXECUTE AS OWNER FOR INSERT, UPDATE NOT FOR REPLICATION AS BEGIN SELECT 1; END;",
        "mssql",
      ),
    ).toEqual({
      timing: "AFTER",
      events: ["INSERT", "UPDATE"],
      body: "SELECT 1;",
      options: ["WITH EXECUTE AS OWNER", "NOT FOR REPLICATION"],
    })
    const twice = "BEGIN TRY SELECT 1 END TRY BEGIN CATCH THROW END CATCH"
    expect(
      parseTrigger(`CREATE TRIGGER t ON a INSTEAD OF DELETE AS ${twice}`, "mssql"),
    ).toMatchObject({ timing: "INSTEAD OF", body: twice })
  })

  it.each(["CREATE TABLE a (n int)", "CREATE TRIGGER t", "CREATE TRIGGER t AFTER INSERT ON a"])(
    "gives nothing for %s",
    (text) => {
      expect(parseTrigger(text, "sqlite")).toBeUndefined()
    },
  )
})

describe("sameTrigger", () => {
  const on = (body: string, head = "AFTER INSERT ON a") =>
    parseTrigger(`CREATE TRIGGER t ${head} BEGIN ${body} END`, "sqlite")!
  const base = on("UPDATE a SET n = 'x  y';")

  it("does not count spaces, comments, quoted names and the last semicolon", () => {
    expect(sameTrigger(base, on("UPDATE  \"a\"\nSET n='x  y' /* c */"), "sqlite")).toBe(true)
  })

  it.each([
    ["a literal", on("UPDATE a SET n = 'x y';")],
    ["a statement", on("UPDATE a SET n = 'x  y'; SELECT 1;")],
    ["the event", on("UPDATE a SET n = 'x  y';", "AFTER DELETE ON a")],
    ["the condition", on("UPDATE a SET n = 'x  y';", "AFTER INSERT ON a WHEN 1")],
  ])("counts %s", (_name, other) => {
    expect(sameTrigger(base, other, "sqlite")).toBe(false)
  })
})

describe("introspected triggers", () => {
  const table = { table_name: "posts", TABLE_NAME: "posts" }
  const column = {
    ...table,
    column_name: "id",
    COLUMN_NAME: "id",
    is_nullable: "NO",
    IS_NULLABLE: "NO",
    data_type: "int",
    DATA_TYPE: "int",
    column_type: "int",
    column_default: null,
    COLUMN_DEFAULT: null,
    column_key: "",
    extra: "",
    is_identity: 0,
  }
  const driver = (dialect: "mysql" | "mssql", triggers: (sql: string) => object[] | undefined) =>
    mockDriver(dialect, {
      query: async (sql: string) => {
        const found = triggers(sql)
        if (found !== undefined) return found as Record<string, unknown>[]
        if (/FROM information_schema\.tables/i.test(sql)) return [table]
        if (/FROM information_schema\.columns/i.test(sql)) return [column]
        return []
      },
      execute: async () => ({ affected: 0 }),
    })

  it("reads each trigger of MySQL once, from SHOW CREATE TRIGGER", async () => {
    const asked: string[] = []
    const live = await introspectMysql(
      driver("mysql", (sql) => {
        if (sql.includes("information_schema.triggers")) {
          return [
            { name: "t`1", tbl: "posts" },
            { name: "t`1", tbl: "posts" },
          ]
        }
        if (!sql.startsWith("SHOW CREATE TRIGGER")) return undefined
        asked.push(sql)
        return [
          {
            "SQL Original Statement":
              "CREATE DEFINER=`a`@`b` TRIGGER t AFTER INSERT ON posts FOR EACH ROW SET @a = '`${x}'",
          },
        ]
      }),
      { database: "app" },
    )
    expect(asked).toEqual(["SHOW CREATE TRIGGER `app`.`t``1`"])
    expect(live.triggers).toEqual([
      {
        name: "t`1",
        table: "posts",
        timing: "AFTER",
        events: ["INSERT"],
        forEach: "ROW",
        functionName: "",
        body: "SET @a = '`${x}'",
      },
    ])
    expect(generateSchemaCode(live)).toContain(`  .triggers(({ createTrigger }) => [
    createTrigger("t\`1")
      .on("posts")
      .after("INSERT")
      .forEachRow()
      .body({ mysql: sql\`SET @a = '\\\`\\\${x}'\` })
      .build(),
  ])`)
  })

  it("warns about what a schema cannot say on SQL Server", async () => {
    const live = await introspectMssql(
      driver("mssql", (sql) =>
        sql.includes("sys.triggers")
          ? [
              { name: "secret", tbl: "posts", def: null, disabled: false },
              {
                name: "off",
                tbl: "posts",
                def: "CREATE TRIGGER off ON posts WITH EXECUTE AS OWNER AFTER INSERT AS SELECT 1",
                disabled: true,
              },
            ]
          : undefined,
      ),
    )
    expect(live.triggers?.map((t) => t.name)).toEqual(["off"])
    expect(live.warnings).toEqual([
      'trigger "secret" on "posts" is left out: its text is encrypted or cannot be read',
      'trigger "off" on "posts": WITH EXECUTE AS OWNER is left out',
      'trigger "off" on "posts": DISABLE TRIGGER is left out',
    ])
  })
})
