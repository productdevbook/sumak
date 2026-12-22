import { describe, expect, it } from "vitest"

import { MigrationFileError } from "../../src/migrate/file-errors.ts"
import {
  dropsForeignKey,
  endsTransaction,
  parseMigrationSql,
  splitMigrationSql,
} from "../../src/migrate/split-sql.ts"
import type { SQLDialect } from "../../src/types.ts"

const sqlOf = (text: string): string[] => splitMigrationSql(text).statements.map((s) => s.sql)

describe("splitMigrationSql with markers", () => {
  it("splits at the markers only, so bodies keep their semicolons", () => {
    const text = `-- sumak:statement
CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN x := 1; RETURN NEW; END $$;
-- sumak:statement
CREATE TRIGGER t AFTER INSERT ON a BEGIN
  INSERT INTO b VALUES (1);
  INSERT INTO b VALUES (2);
END;
-- sumak:statement destructive
DROP TABLE "drafts";
`
    expect(splitMigrationSql(text)).toEqual({
      headers: [],
      statements: [
        {
          sql: "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN x := 1; RETURN NEW; END $$",
          destructive: false,
        },
        {
          sql: "CREATE TRIGGER t AFTER INSERT ON a BEGIN\n  INSERT INTO b VALUES (1);\n  INSERT INTO b VALUES (2);\nEND",
          destructive: false,
        },
        { sql: 'DROP TABLE "drafts"', destructive: true },
      ],
    })
  })

  it("returns the headers, and a marker is the whole line", () => {
    const text = `-- sumak:transaction none
-- sumak:replaces 20261218143000 20261218143001
-- sumak:statement
SELECT '
  -- sumak:statement ';
`
    expect(splitMigrationSql(text)).toEqual({
      headers: ["-- sumak:transaction none", "-- sumak:replaces 20261218143000 20261218143001"],
      statements: [{ sql: "SELECT '\n  -- sumak:statement '", destructive: false }],
    })
  })

  it("leaves out a part that has only comments", () => {
    expect(sqlOf("-- sumak:statement\n-- nothing here\n-- sumak:statement\nSELECT 1;")).toEqual([
      "SELECT 1",
    ])
  })

  it.each([
    ["an unknown header", "-- sumak:transactions none\nSELECT 1;"],
    [
      "a marker with a typo",
      "-- sumak:statement\nSELECT 1;\n-- sumak:statement destructve\nSELECT 2;",
    ],
    ["SQL before the first marker", "SELECT 1;\n-- sumak:statement\nSELECT 2;"],
    ["a foreign key without its parent", '-- sumak:drops foreign key "a" ("b")\nSELECT 1;'],
    ["a header after a statement", "SELECT 1;\n-- sumak:transaction none\n"],
    ["a header after a marker", "-- sumak:statement\n-- sumak:rebuild\nSELECT 1;"],
    ["a rebuild without a transaction", "-- sumak:rebuild\n-- sumak:transaction none\n"],
  ])("throws on %s", (_name, text) => {
    expect(() => splitMigrationSql(text)).toThrow(MigrationFileError)
  })

  it("takes the header that drops a foreign key, with any name in quotes", () => {
    const header = dropsForeignKey('a"b', ["x, y", "z)"], "The Parent")
    expect(header).toBe('-- sumak:drops foreign key "a""b" ("x, y", "z)") REFERENCES "The Parent"')
    expect(splitMigrationSql(`-- sumak:rebuild\n${header}\nSELECT 1;`).headers).toEqual([
      "-- sumak:rebuild",
      header,
    ])
  })

  it("names the file in the error", () => {
    expect(() => parseMigrationSql("-- sumak:nope", "20261218143000_a.sql")).toThrow(
      '20261218143000_a.sql: unknown line "-- sumak:nope"',
    )
  })
})

describe("splitMigrationSql without markers", () => {
  it.each<[string, string, string[]]>([
    ["plain statements", "SELECT 1; SELECT 2;\n", ["SELECT 1", "SELECT 2"]],
    ["a last statement without its semicolon", "SELECT 1;\nSELECT 2", ["SELECT 1", "SELECT 2"]],
    ["a string", "SELECT 'a;''b;'; SELECT 2", ["SELECT 'a;''b;'", "SELECT 2"]],
    [
      "quoted names",
      'SELECT "a;b", `c;d`, [e;f]; SELECT 2',
      ['SELECT "a;b", `c;d`, [e;f]', "SELECT 2"],
    ],
    ["a line comment", "SELECT 1 -- a; b\n; SELECT 2", ["SELECT 1 -- a; b", "SELECT 2"]],
    ["a block comment", "SELECT /* a; ' */ 1; SELECT 2", ["SELECT /* a; ' */ 1", "SELECT 2"]],
    ["a dollar quote", "SELECT $$a;b$$; SELECT 2", ["SELECT $$a;b$$", "SELECT 2"]],
    ["a tagged dollar quote", "SELECT $x$a;$$;b$x$; SELECT 2", ["SELECT $x$a;$$;b$x$", "SELECT 2"]],
    ["a dollar in a name", "SELECT a$b$c; SELECT 2", ["SELECT a$b$c", "SELECT 2"]],
    [
      "an array type",
      "CREATE TABLE a (b int[]); SELECT 2",
      ["CREATE TABLE a (b int[])", "SELECT 2"],
    ],
    [
      "nested arrays",
      "SELECT ARRAY[[1, 2], [3, 4]]; SELECT 2",
      ["SELECT ARRAY[[1, 2], [3, 4]]", "SELECT 2"],
    ],
    [
      "a bracket in an array",
      "SELECT ARRAY['a];b']; SELECT 2",
      ["SELECT ARRAY['a];b']", "SELECT 2"],
    ],
    ["comments and nothing else", "-- just; a note\n/* ; */\n", []],
    ["CRLF and a BOM", "\uFEFFSELECT 1;\r\nSELECT 2;\r\n", ["SELECT 1", "SELECT 2"]],
  ])("keeps %s whole", (_name, text, expected) => {
    expect(sqlOf(text)).toEqual(expected)
  })

  it("reads a backslash in an E string of PostgreSQL", () => {
    expect(sqlOf("SELECT E'it\\'s; ok'; SELECT 'C:\\'; SELECT 2")).toEqual([
      "SELECT E'it\\'s; ok'",
      "SELECT 'C:\\'",
      "SELECT 2",
    ])
  })

  it.each<[SQLDialect, string, string[]]>([
    ["mysql", "SELECT 'it\\'s; ok'; SELECT 2", ["SELECT 'it\\'s; ok'", "SELECT 2"]],
    ["mysql", 'SELECT "a\\"; b"; SELECT 2', ['SELECT "a\\"; b"', "SELECT 2"]],
    ["mysql", "SELECT 1 # don't; stop\n; SELECT 2", ["SELECT 1 # don't; stop", "SELECT 2"]],
    ["mysql", "SELECT 5--1; SELECT 2", ["SELECT 5--1", "SELECT 2"]],
    ["mysql", "# only a note\n", []],
    ["sqlite", "SELECT 'C:\\'; SELECT 2", ["SELECT 'C:\\'", "SELECT 2"]],
    ["pg", "SELECT /* a /* b */ ; */ 1; SELECT 2", ["SELECT /* a /* b */ ; */ 1", "SELECT 2"]],
    ["pg", "SELECT ARRAY [';']; SELECT 2", ["SELECT ARRAY [';']", "SELECT 2"]],
  ])("reads quotes and comments as %s does: %s", (dialect, text, expected) => {
    const { statements } = parseMigrationSql(text, undefined, dialect)
    expect(statements.map((s) => s.sql)).toEqual(expected)
  })

  const trigger = "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET n = 1; DELETE FROM c; END"

  it.each<[SQLDialect | undefined, string, string]>([
    ["sqlite", "a trigger", trigger],
    [undefined, "a trigger of an unknown database", trigger],
    [
      "sqlite",
      "a CASE in a trigger",
      "CREATE TEMP TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET n = CASE WHEN 1 THEN 2 END; SELECT 1; END",
    ],
    [
      "sqlite",
      "a column named end",
      "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET n = NEW.end; SELECT 1; END",
    ],
    [
      "mysql",
      "a trigger with a definer and flow control",
      "CREATE DEFINER=`root`@`%` TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN IF NEW.n < 0 THEN SET NEW.n = 0; END IF; CASE NEW.n WHEN 1 THEN SET @a = 1; END CASE; WHILE @a < 3 DO SET @a = @a + 1; END WHILE; END",
    ],
    [
      "mysql",
      "a procedure",
      "CREATE PROCEDURE p() BEGIN DECLARE x INT; BEGIN SET x = 1; END; SELECT x; END",
    ],
    [
      "mssql",
      "a trigger with a transaction and TRY",
      "CREATE OR ALTER TRIGGER t ON a AFTER INSERT AS BEGIN BEGIN TRY BEGIN TRAN; DELETE FROM b; COMMIT; END TRY BEGIN CATCH THROW; END CATCH; END",
    ],
    [
      "pg",
      "a function with a SQL body",
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END",
    ],
  ])("keeps the body whole on %s: %s", (dialect, _name, body) => {
    const { statements } = parseMigrationSql(`SELECT 0; ${body};\nSELECT 2;`, undefined, dialect)
    expect(statements.map((s) => s.sql)).toEqual(["SELECT 0", body, "SELECT 2"])
  })

  it("reads begin as the name of a parameter on PostgreSQL", () => {
    const body = "CREATE FUNCTION f(begin int) RETURNS int LANGUAGE sql AS $$ SELECT begin; $$"
    const { statements } = parseMigrationSql(`${body};\nSELECT 2;`, undefined, "pg")
    expect(statements.map((s) => s.sql)).toEqual([body, "SELECT 2"])
  })

  it("splits after BEGIN of a transaction", () => {
    expect(sqlOf("BEGIN; CREATE TABLE a (n int); COMMIT;")).toEqual([
      "BEGIN",
      "CREATE TABLE a (n int)",
      "COMMIT",
    ])
  })

  it("ends a batch at GO on SQL Server, and a module only there", () => {
    const text =
      "CREATE TABLE a (go int)\nGO\nCREATE PROCEDURE p AS SELECT 1; SELECT 2;\n  go  \nSELECT 'x\nGO\n'; SELECT 3"
    const on = (dialect: SQLDialect) =>
      parseMigrationSql(text, undefined, dialect).statements.map((s) => s.sql)
    expect(on("mssql")).toEqual([
      "CREATE TABLE a (go int)",
      "CREATE PROCEDURE p AS SELECT 1; SELECT 2",
      "SELECT 'x\nGO\n'",
      "SELECT 3",
    ])
    expect(on("sqlite")[0]).toContain("GO")
  })

  it("keeps the statements mysqldump writes as version comments", () => {
    const view = "/*!50001 CREATE VIEW v AS SELECT 1 */"
    expect(sqlOf(`${view};\nSELECT 2;`)).toEqual([view, "SELECT 2"])
    const on = (dialect: SQLDialect) => parseMigrationSql(view, undefined, dialect).statements
    expect(on("mysql")).toHaveLength(1)
    expect(on("pg")).toEqual([])
  })

  it("reads a header above the first statement", () => {
    expect(splitMigrationSql("-- by hand\n-- sumak:transaction none\nVACUUM;")).toEqual({
      headers: ["-- sumak:transaction none"],
      statements: [{ sql: "VACUUM", destructive: false }],
    })
  })
})

describe("endsTransaction", () => {
  it.each<[SQLDialect, string]>([
    ["pg", "COMMIT"],
    ["pg", "/* done */ commit work"],
    ["pg", "END"],
    ["pg", "ABORT"],
    ["pg", "ROLLBACK AND CHAIN"],
    ["pg", "PREPARE TRANSACTION 'x'"],
    ["pg", "CREATE TABLE a (id int); -- a note\nCOMMIT; SELECT 1"],
    ["sqlite", "END TRANSACTION"],
    ["sqlite", "ROLLBACK TRANSACTION"],
    ["mssql", "CREATE TABLE a (id int) COMMIT TRAN"],
    ["mssql", "IF @@TRANCOUNT > 0 ROLLBACK"],
  ])("is true on %s for %s", (dialect, sql) => {
    expect(endsTransaction(sql, dialect)).toBe(true)
  })

  it.each<[SQLDialect, string]>([
    ["pg", "ROLLBACK TO SAVEPOINT a"],
    ["pg", "ROLLBACK WORK TO a"],
    ["pg", "CREATE TEMP TABLE a (id int) ON COMMIT DROP"],
    ["pg", "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END"],
    ["pg", "CREATE PROCEDURE p() LANGUAGE plpgsql AS $$ BEGIN COMMIT; END $$"],
    ["pg", "INSERT INTO a VALUES ('x; COMMIT')"],
    ["pg", "SELECT 1 -- ; COMMIT"],
    ["pg", 'ALTER TABLE a RENAME "commit" TO b'],
    ["sqlite", "CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM b; END"],
    ["sqlite", "CREATE TABLE a (id integer UNIQUE ON CONFLICT ROLLBACK)"],
    ["mssql", "CREATE OR ALTER PROCEDURE p AS BEGIN TRAN; COMMIT"],
    ["mssql", "ALTER TABLE a ADD [commit] int"],
  ])("is false on %s for %s", (dialect, sql) => {
    expect(endsTransaction(sql, dialect)).toBe(false)
  })
})
