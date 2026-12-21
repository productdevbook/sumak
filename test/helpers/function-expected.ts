export type Expected =
  | { readonly unsupported: string }
  | {
      readonly sql: string
      readonly params: readonly unknown[]
      readonly value?: readonly unknown[]
    }

export const FN_EXPECTED: Record<string, Record<"pg" | "mysql" | "sqlite" | "mssql", Expected>> = {
  upper: {
    pg: {
      sql: 'SELECT UPPER("s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
    mysql: {
      sql: "SELECT UPPER(`s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
    sqlite: {
      sql: 'SELECT UPPER("s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["HéLLO WöRLD"],
    },
    mssql: {
      sql: "SELECT UPPER([s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
  },
  lower: {
    pg: {
      sql: 'SELECT LOWER("s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héllo wörld"],
    },
    mysql: {
      sql: "SELECT LOWER(`s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["héllo wörld"],
    },
    sqlite: {
      sql: 'SELECT LOWER("s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["héllo wörld"],
    },
    mssql: {
      sql: "SELECT LOWER([s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["héllo wörld"],
    },
  },
  concat: {
    pg: {
      sql: 'SELECT CONCAT("s", \'-\', "s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héllo wörld-héllo wörld"],
    },
    mysql: {
      sql: "SELECT CONCAT(`s`, '-', `s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["héllo wörld-héllo wörld"],
    },
    sqlite: {
      sql: 'SELECT CONCAT("s", \'-\', "s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["héllo wörld-héllo wörld"],
    },
    mssql: {
      sql: "SELECT CONCAT([s], N'-', [s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["héllo wörld-héllo wörld"],
    },
  },
  substring: {
    pg: {
      sql: 'SELECT SUBSTRING("s", 2, 3) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["éll"],
    },
    mysql: {
      sql: "SELECT SUBSTRING(`s`, 2, 3) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["éll"],
    },
    sqlite: {
      sql: 'SELECT SUBSTRING("s", 2, 3) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["éll"],
    },
    mssql: {
      sql: "SELECT SUBSTRING([s], 2, 3) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["éll"],
    },
  },
  "substring/no-length": {
    pg: {
      sql: 'SELECT SUBSTRING("s", 2) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["éllo wörld"],
    },
    mysql: {
      sql: "SELECT SUBSTRING(`s`, 2) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["éllo wörld"],
    },
    sqlite: {
      sql: 'SELECT SUBSTRING("s", 2) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["éllo wörld"],
    },
    mssql: {
      sql: "SELECT SUBSTRING([s], 2, 2147483647) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["éllo wörld"],
    },
  },
  trim: {
    pg: {
      sql: 'SELECT TRIM("pad") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["pad"],
    },
    mysql: {
      sql: "SELECT TRIM(`pad`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["pad"],
    },
    sqlite: {
      sql: 'SELECT TRIM("pad") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["pad"],
    },
    mssql: {
      sql: "SELECT TRIM([pad]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["pad"],
    },
  },
  ltrim: {
    pg: {
      sql: 'SELECT LTRIM("pad") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["pad  "],
    },
    mysql: {
      sql: "SELECT LTRIM(`pad`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["pad  "],
    },
    sqlite: {
      sql: 'SELECT LTRIM("pad") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["pad  "],
    },
    mssql: {
      sql: "SELECT LTRIM([pad]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["pad  "],
    },
  },
  rtrim: {
    pg: {
      sql: 'SELECT RTRIM("pad") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["  pad"],
    },
    mysql: {
      sql: "SELECT RTRIM(`pad`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["  pad"],
    },
    sqlite: {
      sql: 'SELECT RTRIM("pad") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["  pad"],
    },
    mssql: {
      sql: "SELECT RTRIM([pad]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["  pad"],
    },
  },
  "ltrim/chars": {
    pg: {
      sql: 'SELECT LTRIM("s", \'hé\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["llo wörld"],
    },
    mysql: {
      unsupported: "LTRIM / RTRIM with a character set",
    },
    sqlite: {
      sql: 'SELECT LTRIM("s", \'hé\') AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["llo wörld"],
    },
    mssql: {
      sql: "SELECT LTRIM([s], N'hé') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["llo wörld"],
    },
  },
  "rtrim/chars": {
    pg: {
      sql: 'SELECT RTRIM("s", \'dl\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héllo wör"],
    },
    mysql: {
      unsupported: "LTRIM / RTRIM with a character set",
    },
    sqlite: {
      sql: 'SELECT RTRIM("s", \'dl\') AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["héllo wör"],
    },
    mssql: {
      sql: "SELECT RTRIM([s], N'dl') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["héllo wör"],
    },
  },
  length: {
    pg: {
      sql: 'SELECT LENGTH("s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [11],
    },
    mysql: {
      sql: "SELECT CHAR_LENGTH(`s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [11],
    },
    sqlite: {
      sql: 'SELECT LENGTH("s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [11],
    },
    mssql: {
      sql: "SELECT LEN([s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [11],
    },
  },
  "length/trailing-spaces": {
    pg: {
      sql: 'SELECT LENGTH("pad") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [7],
    },
    mysql: {
      sql: "SELECT CHAR_LENGTH(`pad`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [7],
    },
    sqlite: {
      sql: 'SELECT LENGTH("pad") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [7],
    },
    mssql: {
      sql: "SELECT LEN([pad]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [5],
    },
  },
  replace: {
    pg: {
      sql: 'SELECT REPLACE("s", \'l\', \'L\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héLLo wörLd"],
    },
    mysql: {
      sql: "SELECT REPLACE(`s`, 'l', 'L') AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["héLLo wörLd"],
    },
    sqlite: {
      sql: 'SELECT REPLACE("s", \'l\', \'L\') AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["héLLo wörLd"],
    },
    mssql: {
      sql: "SELECT REPLACE([s], N'l', N'L') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["héLLo wörLd"],
    },
  },
  position: {
    pg: {
      sql: 'SELECT POSITION(\'w\' IN "s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [7],
    },
    mysql: {
      sql: "SELECT POSITION('w' IN `s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [7],
    },
    sqlite: {
      sql: 'SELECT INSTR("s", \'w\') AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [7],
    },
    mssql: {
      sql: "SELECT CHARINDEX(N'w', [s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [7],
    },
  },
  "position/missing": {
    pg: {
      sql: 'SELECT POSITION(\'z\' IN "s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0],
    },
    mysql: {
      sql: "SELECT POSITION('z' IN `s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0],
    },
    sqlite: {
      sql: 'SELECT INSTR("s", \'z\') AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0],
    },
    mssql: {
      sql: "SELECT CHARINDEX(N'z', [s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0],
    },
  },
  overlay: {
    pg: {
      sql: 'SELECT OVERLAY("s" PLACING \'***\' FROM 2 FOR 3) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["h***o wörld"],
    },
    mysql: {
      unsupported: "OVERLAY",
    },
    sqlite: {
      unsupported: "OVERLAY",
    },
    mssql: {
      unsupported: "OVERLAY",
    },
  },
  reverse: {
    pg: {
      sql: 'SELECT REVERSE("s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["dlröw olléh"],
    },
    mysql: {
      sql: "SELECT REVERSE(`s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["dlröw olléh"],
    },
    sqlite: {
      unsupported: "REVERSE",
    },
    mssql: {
      sql: "SELECT REVERSE([s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["dlröw olléh"],
    },
  },
  regexpReplace: {
    pg: {
      sql: 'SELECT REGEXP_REPLACE("s", \'[aeiou]\', \'_\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héll_ wörld"],
    },
    mysql: {
      sql: "SELECT REGEXP_REPLACE(`s`, '[aeiou]', '_') AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["héll_ wörld"],
    },
    sqlite: {
      unsupported: "REGEXP_REPLACE",
    },
    mssql: {
      unsupported: "REGEXP_REPLACE",
    },
  },
  regexpLike: {
    pg: {
      sql: 'SELECT CASE WHEN REGEXP_LIKE("s", \'^h\') THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 0, 0],
    },
    mysql: {
      sql: "SELECT CASE WHEN REGEXP_LIKE(`s`, '^h') THEN 1 ELSE 0 END AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 0, 0],
    },
    sqlite: {
      unsupported: "REGEXP_LIKE",
    },
    mssql: {
      unsupported: "REGEXP_LIKE",
    },
  },
  regexpMatches: {
    pg: {
      sql: 'SELECT REGEXP_MATCHES("s", \'l+\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [["ll"]],
    },
    mysql: {
      unsupported: "REGEXP_MATCHES",
    },
    sqlite: {
      unsupported: "REGEXP_MATCHES",
    },
    mssql: {
      unsupported: "REGEXP_MATCHES",
    },
  },
  regexpSubstr: {
    pg: {
      sql: 'SELECT REGEXP_SUBSTR("s", \'w.r\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["wör"],
    },
    mysql: {
      sql: "SELECT REGEXP_SUBSTR(`s`, 'w.r') AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["wör"],
    },
    sqlite: {
      unsupported: "REGEXP_SUBSTR",
    },
    mssql: {
      unsupported: "REGEXP_SUBSTR",
    },
  },
  abs: {
    pg: {
      sql: 'SELECT ABS("n") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [7],
    },
    mysql: {
      sql: "SELECT ABS(`n`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [7],
    },
    sqlite: {
      sql: 'SELECT ABS("n") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [7],
    },
    mssql: {
      sql: "SELECT ABS([n]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [7],
    },
  },
  round: {
    pg: {
      sql: 'SELECT ROUND("x") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [2],
    },
    mysql: {
      sql: "SELECT ROUND(`x`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [2],
    },
    sqlite: {
      sql: 'SELECT ROUND("x") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [3],
    },
    mssql: {
      sql: "SELECT ROUND([x], 0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [3],
    },
  },
  "round/float": {
    pg: {
      sql: 'SELECT ROUND(("x" + 0.123)::numeric, 1)::float8 AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [2.6],
    },
    mysql: {
      sql: "SELECT ROUND((`x` + 0.123), 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [2.6],
    },
    sqlite: {
      sql: 'SELECT ROUND(("x" + 0.123), 1) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [2.6],
    },
    mssql: {
      sql: "SELECT ROUND(([x] + 0.123), 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [2.6],
    },
  },
  "round/precision": {
    pg: {
      sql: 'SELECT ROUND("n"::numeric, 1)::float8 AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-7],
    },
    mysql: {
      sql: "SELECT ROUND(`n`, 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-7],
    },
    sqlite: {
      sql: 'SELECT ROUND("n", 1) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-7],
    },
    mssql: {
      sql: "SELECT ROUND([n], 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-7],
    },
  },
  ceil: {
    pg: {
      sql: 'SELECT CEIL("x") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [3],
    },
    mysql: {
      sql: "SELECT CEIL(`x`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [3],
    },
    sqlite: {
      sql: 'SELECT CEIL("x") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [3],
    },
    mssql: {
      sql: "SELECT CEILING([x]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [3],
    },
  },
  floor: {
    pg: {
      sql: 'SELECT FLOOR("x") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [2],
    },
    mysql: {
      sql: "SELECT FLOOR(`x`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [2],
    },
    sqlite: {
      sql: 'SELECT FLOOR("x") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [2],
    },
    mssql: {
      sql: "SELECT FLOOR([x]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [2],
    },
  },
  greatest: {
    pg: {
      sql: 'SELECT GREATEST("n", 3, -9) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [3],
    },
    mysql: {
      sql: "SELECT GREATEST(`n`, 3, -9) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [3],
    },
    sqlite: {
      sql: 'SELECT MAX("n", 3, -9) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [3],
    },
    mssql: {
      sql: "SELECT GREATEST([n], 3, -9) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [3],
    },
  },
  least: {
    pg: {
      sql: 'SELECT LEAST("n", 3, -9) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-9],
    },
    mysql: {
      sql: "SELECT LEAST(`n`, 3, -9) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-9],
    },
    sqlite: {
      sql: 'SELECT MIN("n", 3, -9) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-9],
    },
    mssql: {
      sql: "SELECT LEAST([n], 3, -9) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-9],
    },
  },
  power: {
    pg: {
      sql: 'SELECT POWER("x", 2) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [6.25],
    },
    mysql: {
      sql: "SELECT POWER(`x`, 2) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [6.25],
    },
    sqlite: {
      sql: 'SELECT POWER("x", 2) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [6.25],
    },
    mssql: {
      sql: "SELECT POWER([x], 2) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [6.25],
    },
  },
  sqrt: {
    pg: {
      sql: 'SELECT SQRT(16) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [4],
    },
    mysql: {
      sql: "SELECT SQRT(16) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [4],
    },
    sqlite: {
      sql: 'SELECT SQRT(16) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [4],
    },
    mssql: {
      sql: "SELECT SQRT(16) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [4],
    },
  },
  ln: {
    pg: {
      sql: 'SELECT LN(1) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0],
    },
    mysql: {
      sql: "SELECT LN(1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0],
    },
    sqlite: {
      sql: 'SELECT LN(1) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0],
    },
    mssql: {
      sql: "SELECT LOG(1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0],
    },
  },
  log: {
    pg: {
      sql: 'SELECT LOG(1000) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [3],
    },
    mysql: {
      sql: "SELECT LOG10(1000) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [3],
    },
    sqlite: {
      sql: 'SELECT LOG(1000) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [3],
    },
    mssql: {
      sql: "SELECT LOG10(1000) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [3],
    },
  },
  exp: {
    pg: {
      sql: 'SELECT EXP(0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      sql: "SELECT EXP(0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [1],
    },
    sqlite: {
      sql: 'SELECT EXP(0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [1],
    },
    mssql: {
      sql: "SELECT EXP(0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  sign: {
    pg: {
      sql: 'SELECT SIGN("n") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-1],
    },
    mysql: {
      sql: "SELECT SIGN(`n`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-1],
    },
    sqlite: {
      sql: 'SELECT SIGN("n") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-1],
    },
    mssql: {
      sql: "SELECT SIGN([n]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-1],
    },
  },
  pi: {
    pg: {
      sql: 'SELECT FLOOR((PI() * 1000)) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [3141],
    },
    mysql: {
      sql: "SELECT FLOOR((PI() * 1000)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [3141],
    },
    sqlite: {
      sql: 'SELECT FLOOR((PI() * 1000)) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [3141],
    },
    mssql: {
      sql: "SELECT FLOOR((PI() * 1000)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [3141],
    },
  },
  degrees: {
    pg: {
      sql: 'SELECT DEGREES(0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0],
    },
    mysql: {
      sql: "SELECT DEGREES(0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0],
    },
    sqlite: {
      sql: 'SELECT DEGREES(0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0],
    },
    mssql: {
      sql: "SELECT DEGREES(0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0],
    },
  },
  radians: {
    pg: {
      sql: 'SELECT RADIANS(0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0],
    },
    mysql: {
      sql: "SELECT RADIANS(0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0],
    },
    sqlite: {
      sql: 'SELECT RADIANS(0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0],
    },
    mssql: {
      sql: "SELECT RADIANS(0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0],
    },
  },
  sin: {
    pg: {
      sql: 'SELECT SIN(0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0],
    },
    mysql: {
      sql: "SELECT SIN(0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0],
    },
    sqlite: {
      sql: 'SELECT SIN(0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0],
    },
    mssql: {
      sql: "SELECT SIN(0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0],
    },
  },
  cos: {
    pg: {
      sql: 'SELECT COS(0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      sql: "SELECT COS(0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [1],
    },
    sqlite: {
      sql: 'SELECT COS(0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [1],
    },
    mssql: {
      sql: "SELECT COS(0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  tan: {
    pg: {
      sql: 'SELECT TAN(0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0],
    },
    mysql: {
      sql: "SELECT TAN(0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0],
    },
    sqlite: {
      sql: 'SELECT TAN(0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0],
    },
    mssql: {
      sql: "SELECT TAN(0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0],
    },
  },
  "op.add": {
    pg: {
      sql: 'SELECT ("n" + 1) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-6],
    },
    mysql: {
      sql: "SELECT (`n` + 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-6],
    },
    sqlite: {
      sql: 'SELECT ("n" + 1) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-6],
    },
    mssql: {
      sql: "SELECT ([n] + 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-6],
    },
  },
  "op.sub": {
    pg: {
      sql: 'SELECT ("n" - 1) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-8],
    },
    mysql: {
      sql: "SELECT (`n` - 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-8],
    },
    sqlite: {
      sql: 'SELECT ("n" - 1) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-8],
    },
    mssql: {
      sql: "SELECT ([n] - 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-8],
    },
  },
  "op.mul": {
    pg: {
      sql: 'SELECT ("n" * 2) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-14],
    },
    mysql: {
      sql: "SELECT (`n` * 2) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-14],
    },
    sqlite: {
      sql: 'SELECT ("n" * 2) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-14],
    },
    mssql: {
      sql: "SELECT ([n] * 2) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-14],
    },
  },
  "op.mod": {
    pg: {
      sql: 'SELECT ("n" % 3) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-1],
    },
    mysql: {
      sql: "SELECT (`n` % 3) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-1],
    },
    sqlite: {
      sql: 'SELECT ("n" % 3) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-1],
    },
    mssql: {
      sql: "SELECT ([n] % 3) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-1],
    },
  },
  "op.neg": {
    pg: {
      sql: 'SELECT (- "n") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [7],
    },
    mysql: {
      sql: "SELECT (- `n`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [7],
    },
    sqlite: {
      sql: 'SELECT (- "n") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [7],
    },
    mssql: {
      sql: "SELECT (- [n]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [7],
    },
  },
  coalesce: {
    pg: {
      sql: 'SELECT COALESCE("nul", "s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héllo wörld"],
    },
    mysql: {
      sql: "SELECT COALESCE(`nul`, `s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["héllo wörld"],
    },
    sqlite: {
      sql: 'SELECT COALESCE("nul", "s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["héllo wörld"],
    },
    mssql: {
      sql: "SELECT COALESCE([nul], [s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["héllo wörld"],
    },
  },
  nullif: {
    pg: {
      sql: 'SELECT NULLIF("s", \'abc\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héllo wörld"],
    },
    mysql: {
      sql: "SELECT NULLIF(`s`, 'abc') AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["héllo wörld"],
    },
    sqlite: {
      sql: 'SELECT NULLIF("s", \'abc\') AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["héllo wörld"],
    },
    mssql: {
      sql: "SELECT NULLIF([s], N'abc') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["héllo wörld"],
    },
  },
  "cast/integer": {
    pg: {
      sql: 'SELECT CAST("n" AS integer) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-7],
    },
    mysql: {
      sql: "SELECT CAST(`n` AS SIGNED) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-7],
    },
    sqlite: {
      sql: 'SELECT CAST("n" AS integer) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-7],
    },
    mssql: {
      sql: "SELECT CAST([n] AS integer) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-7],
    },
  },
  "cast/text": {
    pg: {
      sql: 'SELECT CAST("n" AS text) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-7],
    },
    mysql: {
      sql: "SELECT CAST(`n` AS CHAR) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-7],
    },
    sqlite: {
      sql: 'SELECT CAST("n" AS text) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-7],
    },
    mssql: {
      sql: "SELECT CAST([n] AS nvarchar(max)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-7],
    },
  },
  "cast/varchar": {
    pg: {
      sql: 'SELECT CAST("n" AS varchar(10)) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-7],
    },
    mysql: {
      sql: "SELECT CAST(`n` AS CHAR(10)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-7],
    },
    sqlite: {
      sql: 'SELECT CAST("n" AS varchar(10)) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-7],
    },
    mssql: {
      sql: "SELECT CAST([n] AS varchar(10)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-7],
    },
  },
  "cast/numeric": {
    pg: {
      sql: 'SELECT CAST("n" AS numeric(10, 2)) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-7],
    },
    mysql: {
      sql: "SELECT CAST(`n` AS DECIMAL(10, 2)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-7],
    },
    sqlite: {
      sql: 'SELECT CAST("n" AS numeric(10, 2)) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-7],
    },
    mssql: {
      sql: "SELECT CAST([n] AS numeric(10, 2)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-7],
    },
  },
  "cast/double": {
    pg: {
      sql: 'SELECT CAST("n" AS double precision) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-7],
    },
    mysql: {
      sql: "SELECT CAST(`n` AS DOUBLE) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-7],
    },
    sqlite: {
      sql: 'SELECT CAST("n" AS double precision) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-7],
    },
    mssql: {
      sql: "SELECT CAST([n] AS float) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-7],
    },
  },
  "cast/timestamp": {
    pg: {
      sql: 'SELECT CAST(CAST(\'2024-03-15 10:30:45\' AS timestamp) AS text) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["2024-03-15 10:30:45"],
    },
    mysql: {
      sql: "SELECT CAST(CAST('2024-03-15 10:30:45' AS DATETIME) AS CHAR) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["2024-03-15 10:30:45"],
    },
    sqlite: {
      sql: 'SELECT CAST(CAST(\'2024-03-15 10:30:45\' AS timestamp) AS text) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [2024],
    },
    mssql: {
      sql: "SELECT CAST(CAST(N'2024-03-15 10:30:45' AS datetime2) AS nvarchar(max)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["2024-03-15 10:30:45"],
    },
  },
  now: {
    pg: {
      sql: 'SELECT NOW() AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
    },
    mysql: {
      sql: "SELECT NOW() AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
    },
    sqlite: {
      sql: 'SELECT CURRENT_TIMESTAMP AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
    },
    mssql: {
      sql: "SELECT CURRENT_TIMESTAMP AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
    },
  },
  currentTimestamp: {
    pg: {
      sql: 'SELECT CURRENT_TIMESTAMP AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
    },
    mysql: {
      sql: "SELECT CURRENT_TIMESTAMP AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
    },
    sqlite: {
      sql: 'SELECT CURRENT_TIMESTAMP AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
    },
    mssql: {
      sql: "SELECT CURRENT_TIMESTAMP AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
    },
  },
  "extract/year": {
    pg: {
      sql: 'SELECT EXTRACT(YEAR FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [2024],
    },
    mysql: {
      sql: "SELECT EXTRACT(YEAR FROM `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [2024],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%Y\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [2024],
    },
    mssql: {
      sql: "SELECT DATEPART(year, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [2024],
    },
  },
  "extract/quarter": {
    pg: {
      sql: 'SELECT EXTRACT(QUARTER FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      sql: "SELECT EXTRACT(QUARTER FROM `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [1],
    },
    sqlite: {
      sql: 'SELECT ((CAST(strftime(\'%m\', "d") AS INTEGER) + 2) / 3) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [1],
    },
    mssql: {
      sql: "SELECT DATEPART(quarter, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  "extract/month": {
    pg: {
      sql: 'SELECT EXTRACT(MONTH FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [3],
    },
    mysql: {
      sql: "SELECT EXTRACT(MONTH FROM `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [3],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%m\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [3],
    },
    mssql: {
      sql: "SELECT DATEPART(month, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [3],
    },
  },
  "extract/day": {
    pg: {
      sql: 'SELECT EXTRACT(DAY FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [15],
    },
    mysql: {
      sql: "SELECT EXTRACT(DAY FROM `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [15],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%d\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [15],
    },
    mssql: {
      sql: "SELECT DATEPART(day, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [15],
    },
  },
  "extract/hour": {
    pg: {
      sql: 'SELECT EXTRACT(HOUR FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [10],
    },
    mysql: {
      sql: "SELECT EXTRACT(HOUR FROM `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [10],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%H\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [10],
    },
    mssql: {
      sql: "SELECT DATEPART(hour, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [10],
    },
  },
  "extract/minute": {
    pg: {
      sql: 'SELECT EXTRACT(MINUTE FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [30],
    },
    mysql: {
      sql: "SELECT EXTRACT(MINUTE FROM `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [30],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%M\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [30],
    },
    mssql: {
      sql: "SELECT DATEPART(minute, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [30],
    },
  },
  "extract/second": {
    pg: {
      sql: 'SELECT EXTRACT(SECOND FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [45],
    },
    mysql: {
      sql: "SELECT EXTRACT(SECOND FROM `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [45],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%S\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [45],
    },
    mssql: {
      sql: "SELECT DATEPART(second, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [45],
    },
  },
  "extract/dow": {
    pg: {
      sql: 'SELECT EXTRACT(DOW FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [5],
    },
    mysql: {
      sql: "SELECT (DAYOFWEEK(`d`) - 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [5],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%w\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [5],
    },
    mssql: {
      sql: "SELECT ((DATEPART(weekday, [d]) + @@DATEFIRST - 1) % 7) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [5],
    },
  },
  "extract/doy": {
    pg: {
      sql: 'SELECT EXTRACT(DOY FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [75],
    },
    mysql: {
      sql: "SELECT DAYOFYEAR(`d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [75],
    },
    sqlite: {
      sql: 'SELECT CAST(strftime(\'%j\', "d") AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [75],
    },
    mssql: {
      sql: "SELECT DATEPART(dayofyear, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [75],
    },
  },
  "extract/week": {
    pg: {
      sql: 'SELECT EXTRACT(WEEK FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [11],
    },
    mysql: {
      sql: "SELECT WEEK(`d`, 3) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [11],
    },
    sqlite: {
      unsupported: "EXTRACT(WEEK FROM …)",
    },
    mssql: {
      sql: "SELECT DATEPART(iso_week, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [11],
    },
  },
  "extract/isodow": {
    pg: {
      sql: 'SELECT EXTRACT(ISODOW FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [5],
    },
    mysql: {
      sql: "SELECT (WEEKDAY(`d`) + 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [5],
    },
    sqlite: {
      sql: 'SELECT ((CAST(strftime(\'%w\', "d") AS INTEGER) + 6) % 7 + 1) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [5],
    },
    mssql: {
      sql: "SELECT (((DATEPART(weekday, [d]) + @@DATEFIRST - 2) % 7) + 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [5],
    },
  },
  "extract/isoyear": {
    pg: {
      sql: 'SELECT EXTRACT(ISOYEAR FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [2024],
    },
    mysql: {
      sql: "SELECT (YEARWEEK(`d`, 3) DIV 100) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [2024],
    },
    sqlite: {
      unsupported: "EXTRACT(ISOYEAR FROM …)",
    },
    mssql: {
      unsupported: "EXTRACT(ISOYEAR FROM …)",
    },
  },
  "extract/epoch": {
    pg: {
      sql: 'SELECT EXTRACT(EPOCH FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1710498645],
    },
    mysql: {
      unsupported: "EXTRACT(EPOCH FROM …)",
    },
    sqlite: {
      unsupported: "EXTRACT(EPOCH FROM …)",
    },
    mssql: {
      unsupported: "EXTRACT(EPOCH FROM …)",
    },
  },
  "extract/century": {
    pg: {
      sql: 'SELECT EXTRACT(CENTURY FROM "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [21],
    },
    mysql: {
      unsupported: "EXTRACT(CENTURY FROM …)",
    },
    sqlite: {
      unsupported: "EXTRACT(CENTURY FROM …)",
    },
    mssql: {
      unsupported: "EXTRACT(CENTURY FROM …)",
    },
  },
  "dateTrunc/month": {
    pg: {
      sql: 'SELECT CAST(DATE_TRUNC(\'month\', "d") AS text) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["2024-03-01 00:00:00"],
    },
    mysql: {
      unsupported: "DATE_TRUNC",
    },
    sqlite: {
      unsupported: "DATE_TRUNC",
    },
    mssql: {
      sql: "SELECT CAST(DATETRUNC(month, [d]) AS nvarchar(max)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["2024-03-01 00:00:00"],
    },
  },
  "dateTrunc/week": {
    pg: {
      sql: 'SELECT CAST(DATE_TRUNC(\'week\', "d") AS text) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["2024-03-11 00:00:00"],
    },
    mysql: {
      unsupported: "DATE_TRUNC",
    },
    sqlite: {
      unsupported: "DATE_TRUNC",
    },
    mssql: {
      sql: "SELECT CAST(DATETRUNC(iso_week, [d]) AS nvarchar(max)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["2024-03-11 00:00:00"],
    },
  },
  "dateTrunc/decade": {
    pg: {
      sql: 'SELECT CAST(DATE_TRUNC(\'decade\', "d") AS text) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["2020-01-01 00:00:00"],
    },
    mysql: {
      unsupported: "DATE_TRUNC",
    },
    sqlite: {
      unsupported: "DATE_TRUNC",
    },
    mssql: {
      unsupported: "DATE_TRUNC('decade', …)",
    },
  },
  age: {
    pg: {
      sql: 'SELECT AGE("d", "d") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["00:00:00"],
    },
    mysql: {
      unsupported: "AGE",
    },
    sqlite: {
      unsupported: "AGE",
    },
    mssql: {
      unsupported: "AGE",
    },
  },
  dateAdd: {
    pg: {
      sql: 'SELECT CAST(("d" + INTERVAL \'2 days\') AS text) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["2024-03-17 10:30:45"],
    },
    mysql: {
      sql: "SELECT CAST(DATE_ADD(`d`, INTERVAL 2 DAY) AS CHAR) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["2024-03-17 10:30:45"],
    },
    sqlite: {
      sql: 'SELECT CAST(datetime("d", \'+2 days\') AS text) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["2024-03-17 10:30:45"],
    },
    mssql: {
      sql: "SELECT CAST(DATEADD(day, 2, [d]) AS nvarchar(max)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["2024-03-17 10:30:45"],
    },
  },
  dateSub: {
    pg: {
      sql: 'SELECT CAST(("d" - INTERVAL \'2 months\') AS text) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["2024-01-15 10:30:45"],
    },
    mysql: {
      sql: "SELECT CAST(DATE_SUB(`d`, INTERVAL 2 MONTH) AS CHAR) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["2024-01-15 10:30:45"],
    },
    sqlite: {
      sql: 'SELECT CAST(datetime("d", \'-2 months\') AS text) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["2024-01-15 10:30:45"],
    },
    mssql: {
      sql: "SELECT CAST(DATEADD(month, -2, [d]) AS nvarchar(max)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["2024-01-15 10:30:45"],
    },
  },
  jsonValue: {
    pg: {
      sql: 'SELECT JSON_VALUE("j", \'$.name\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["x"],
    },
    mysql: {
      sql: "SELECT JSON_VALUE(`j`, '$.name') AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["x"],
    },
    sqlite: {
      unsupported: "JSON_VALUE function",
    },
    mssql: {
      sql: "SELECT JSON_VALUE([j], N'$.name') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["x"],
    },
  },
  jsonQuery: {
    pg: {
      sql: 'SELECT JSON_QUERY("j", \'$.a\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [
        {
          b: 1,
        },
      ],
    },
    mysql: {
      unsupported: "JSON_QUERY function",
    },
    sqlite: {
      unsupported: "JSON_QUERY function",
    },
    mssql: {
      sql: "SELECT JSON_QUERY([j], N'$.a') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [
        {
          b: 1,
        },
      ],
    },
  },
  jsonExists: {
    pg: {
      sql: 'SELECT CASE WHEN JSON_EXISTS("j", \'$.name\') THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 0, 0],
    },
    mysql: {
      sql: "SELECT CASE WHEN JSON_CONTAINS_PATH(`j`, 'one', '$.name') THEN 1 ELSE 0 END AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 0, 0],
    },
    sqlite: {
      sql: 'SELECT CASE WHEN (json_type("j", \'$.name\') IS NOT NULL) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 0, 0],
    },
    mssql: {
      sql: "SELECT CASE WHEN (JSON_PATH_EXISTS([j], N'$.name') = 1) THEN 1 ELSE 0 END AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [1, 0, 0],
    },
  },
  isJson: {
    pg: {
      sql: 'SELECT CASE WHEN ("j" IS JSON) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mysql: {
      sql: "SELECT CASE WHEN JSON_VALID(`j`) THEN 1 ELSE 0 END AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 1, 1],
    },
    sqlite: {
      sql: 'SELECT CASE WHEN json_valid("j") THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mssql: {
      sql: "SELECT CASE WHEN (ISJSON([j], VALUE) = 1) THEN 1 ELSE 0 END AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [1, 1, 1],
    },
  },
  "isJson/negated": {
    pg: {
      sql: 'SELECT CASE WHEN ("s" IS NOT JSON) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mysql: {
      sql: "SELECT CASE WHEN (NOT JSON_VALID(`s`)) THEN 1 ELSE 0 END AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 1, 1],
    },
    sqlite: {
      sql: 'SELECT CASE WHEN (NOT json_valid("s")) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mssql: {
      sql: "SELECT CASE WHEN (ISJSON([s], VALUE) = 0) THEN 1 ELSE 0 END AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [1, 1, 1],
    },
  },
  "isJson/object": {
    pg: {
      sql: 'SELECT CASE WHEN ("j" IS JSON OBJECT) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mysql: {
      unsupported: "IS JSON SCALAR / ARRAY / OBJECT",
    },
    sqlite: {
      unsupported: "IS JSON SCALAR / ARRAY / OBJECT",
    },
    mssql: {
      sql: "SELECT CASE WHEN (ISJSON([j], OBJECT) = 1) THEN 1 ELSE 0 END AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [1, 1, 1],
    },
  },
  "jsonRef/->": {
    pg: {
      sql: 'SELECT "j"->\'a\' AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [
        {
          b: 1,
        },
      ],
    },
    mysql: {
      sql: "SELECT `j`->'$.\"a\"' AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [
        {
          b: 1,
        },
      ],
    },
    sqlite: {
      sql: 'SELECT "j"->\'$."a"\' AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [
        {
          b: 1,
        },
      ],
    },
    mssql: {
      sql: "SELECT (SELECT CASE [type] WHEN 0 THEN N'null' WHEN 1 THEN N'\"' + STRING_ESCAPE([value], 'json') + N'\"' ELSE [value] END FROM OPENJSON(CASE WHEN ISJSON([j]) = 1 THEN [j] END) WHERE [key] = N'a') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [{ b: 1 }],
    },
  },
  "jsonRef/->>": {
    pg: {
      sql: 'SELECT "j"->>\'name\' AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["x"],
    },
    mysql: {
      sql: "SELECT `j`->>'$.\"name\"' AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["x"],
    },
    sqlite: {
      sql: 'SELECT "j"->>\'$."name"\' AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["x"],
    },
    mssql: {
      sql: "SELECT (SELECT [value] FROM OPENJSON(CASE WHEN ISJSON([j]) = 1 THEN [j] END) WHERE [key] = N'name') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["x"],
    },
  },
  "jsonRef/#>": {
    pg: {
      sql: 'SELECT "j"#>\'{a,b}\' AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported:
        "#> JSON path operator — use JSON_EXTRACT(expr, '$.a.b') or chained '->' on MySQL",
    },
    sqlite: {
      unsupported:
        "#> JSON path operator — use json_extract(expr, '$.a.b') or chained '->' on SQLite",
    },
    mssql: {
      sql: "SELECT (SELECT CASE [type] WHEN 0 THEN N'null' WHEN 1 THEN N'\"' + STRING_ESCAPE([value], 'json') + N'\"' ELSE [value] END FROM OPENJSON(CASE WHEN ISJSON([j]) = 1 THEN [j] END, N'$.\"a\"') WHERE [key] = N'b') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  "jsonRef/#>>": {
    pg: {
      sql: 'SELECT "j"#>>\'{a,b}\' AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported:
        "#>> JSON path operator — use JSON_EXTRACT(expr, '$.a.b') or chained '->' on MySQL",
    },
    sqlite: {
      unsupported:
        "#>> JSON path operator — use json_extract(expr, '$.a.b') or chained '->' on SQLite",
    },
    mssql: {
      sql: "SELECT (SELECT [value] FROM OPENJSON(CASE WHEN ISJSON([j]) = 1 THEN [j] END, N'$.\"a\"') WHERE [key] = N'b') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  jsonBuildObject: {
    pg: {
      sql: 'SELECT JSON_BUILD_OBJECT(\'k\', "s", \'n\', "n") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [
        {
          k: "héllo wörld",
          n: -7,
        },
      ],
    },
    mysql: {
      sql: "SELECT JSON_OBJECT('k', `s`, 'n', `n`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [
        {
          k: "héllo wörld",
          n: -7,
        },
      ],
    },
    sqlite: {
      sql: 'SELECT json_object(\'k\', "s", \'n\', "n") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [
        {
          k: "héllo wörld",
          n: -7,
        },
      ],
    },
    mssql: {
      sql: "SELECT JSON_OBJECT(N'k': [s], N'n': [n]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [
        {
          k: "héllo wörld",
          n: -7,
        },
      ],
    },
  },
  toJson: {
    pg: {
      sql: 'SELECT TO_JSON("s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héllo wörld"],
    },
    mysql: {
      unsupported: "TO_JSON",
    },
    sqlite: {
      sql: 'SELECT json_quote("s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ['"héllo wörld"'],
    },
    mssql: {
      unsupported: "TO_JSON",
    },
  },
  "jsonCol.atPath": {
    pg: {
      sql: 'SELECT "j"#>\'{a,b}\' AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported:
        "#> JSON path operator — use JSON_EXTRACT(expr, '$.a.b') or chained '->' on MySQL",
    },
    sqlite: {
      unsupported:
        "#> JSON path operator — use json_extract(expr, '$.a.b') or chained '->' on SQLite",
    },
    mssql: {
      sql: "SELECT (SELECT CASE [type] WHEN 0 THEN N'null' WHEN 1 THEN N'\"' + STRING_ESCAPE([value], 'json') + N'\"' ELSE [value] END FROM OPENJSON(CASE WHEN ISJSON([j]) = 1 THEN [j] END, N'$.\"a\"') WHERE [key] = N'b') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  "jsonCol.textPath": {
    pg: {
      sql: 'SELECT "j"#>>\'{a,b}\' AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported:
        "#>> JSON path operator — use JSON_EXTRACT(expr, '$.a.b') or chained '->' on MySQL",
    },
    sqlite: {
      unsupported:
        "#>> JSON path operator — use json_extract(expr, '$.a.b') or chained '->' on SQLite",
    },
    mssql: {
      sql: "SELECT (SELECT [value] FROM OPENJSON(CASE WHEN ISJSON([j]) = 1 THEN [j] END, N'$.\"a\"') WHERE [key] = N'b') AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  textSearch: {
    pg: {
      sql: 'SELECT CASE WHEN (to_tsvector("s") @@ to_tsquery(\'hello\')) THEN 1 ELSE 0 END AS "v" FROM "fn_docs" ORDER BY "id" ASC',
      params: [],
      value: [1, 0, 1],
    },
    mysql: {
      sql: "SELECT CASE WHEN MATCH(`s`) AGAINST('hello') THEN 1 ELSE 0 END AS `v` FROM `fn_docs` ORDER BY `id` ASC",
      params: [],
      value: [1, 0, 1],
    },
    sqlite: {
      sql: 'SELECT CASE WHEN ("s" MATCH \'hello\') THEN 1 ELSE 0 END AS "v" FROM "fn_docs" ORDER BY "id" ASC',
      params: [],
    },
    mssql: {
      sql: "SELECT CASE WHEN CONTAINS(([s]), N'hello') THEN 1 ELSE 0 END AS [v] FROM [fn_docs] ORDER BY [id] ASC",
      params: [],
    },
  },
  arrayContains: {
    pg: {
      sql: 'SELECT CASE WHEN ("tags" @> "tags") THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mysql: {
      unsupported: "array operators (@>, <@, &&)",
    },
    sqlite: {
      unsupported: "array operators (@>, <@, &&)",
    },
    mssql: {
      unsupported: "array operators (@>, <@, &&)",
    },
  },
  arrayContainedBy: {
    pg: {
      sql: 'SELECT CASE WHEN ("tags" <@ "tags") THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mysql: {
      unsupported: "array operators (@>, <@, &&)",
    },
    sqlite: {
      unsupported: "array operators (@>, <@, &&)",
    },
    mssql: {
      unsupported: "array operators (@>, <@, &&)",
    },
  },
  arrayOverlaps: {
    pg: {
      sql: 'SELECT CASE WHEN ("tags" && "tags") THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 0, 0],
    },
    mysql: {
      unsupported: "array operators (@>, <@, &&)",
    },
    sqlite: {
      unsupported: "array operators (@>, <@, &&)",
    },
    mssql: {
      unsupported: "array operators (@>, <@, &&)",
    },
  },
  arrayLiteral: {
    pg: {
      sql: 'SELECT ARRAY[1, 2] AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [[1, 2]],
    },
    mysql: {
      unsupported: "ARRAY[...] literal (use JSON_ARRAY(...) or raw SQL for MySQL)",
    },
    sqlite: {
      unsupported: "ARRAY[...] literal (SQLite has no array literal — use JSON arrays or raw SQL)",
    },
    mssql: {
      unsupported: "ARRAY[...] literal (MSSQL has no array literal — use OPENJSON / table values)",
    },
  },
  arrayAppend: {
    pg: {
      sql: 'SELECT ARRAY_APPEND("tags", \'c\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [["a", "c"]],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayPrepend: {
    pg: {
      sql: 'SELECT ARRAY_PREPEND(\'c\', "tags") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [["c", "a"]],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayCat: {
    pg: {
      sql: 'SELECT ARRAY_CAT("tags", "tags") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [["a", "a"]],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayLength: {
    pg: {
      sql: 'SELECT ARRAY_LENGTH("tags", 1) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayPositions: {
    pg: {
      sql: 'SELECT ARRAY_POSITIONS("tags", \'a\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [[1]],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayPosition: {
    pg: {
      sql: 'SELECT ARRAY_POSITION("tags", \'a\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayRemove: {
    pg: {
      sql: 'SELECT ARRAY_REMOVE("tags", \'a\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [[]],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayReplace: {
    pg: {
      sql: 'SELECT ARRAY_REPLACE("tags", \'a\', \'z\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [["z"]],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  arrayToString: {
    pg: {
      sql: 'SELECT ARRAY_TO_STRING("tags", \',\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["a"],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  unnest: {
    pg: {
      sql: 'SELECT UNNEST("tags") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["a"],
    },
    mysql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    sqlite: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
    mssql: {
      unsupported: "PostgreSQL array functions (array_append / array_cat / unnest / …)",
    },
  },
  nextval: {
    pg: {
      sql: 'SELECT NEXTVAL(\'fn_seq\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported: "nextval / currval / setval",
    },
    sqlite: {
      unsupported: "nextval / currval / setval",
    },
    mssql: {
      unsupported: "nextval / currval / setval",
    },
  },
  currval: {
    pg: {
      sql: 'SELECT CURRVAL(\'fn_seq\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      unsupported: "nextval / currval / setval",
    },
    sqlite: {
      unsupported: "nextval / currval / setval",
    },
    mssql: {
      unsupported: "nextval / currval / setval",
    },
  },
  setval: {
    pg: {
      sql: 'SELECT SETVAL(\'fn_seq\', 10) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [10],
    },
    mysql: {
      unsupported: "nextval / currval / setval",
    },
    sqlite: {
      unsupported: "nextval / currval / setval",
    },
    mssql: {
      unsupported: "nextval / currval / setval",
    },
  },
  count: {
    pg: {
      sql: 'SELECT COUNT(*) AS "v" FROM "fn_rows"',
      params: [],
      value: [3],
    },
    mysql: {
      sql: "SELECT COUNT(*) AS `v` FROM `fn_rows`",
      params: [],
      value: [3],
    },
    sqlite: {
      sql: 'SELECT COUNT(*) AS "v" FROM "fn_rows"',
      params: [],
      value: [3],
    },
    mssql: {
      sql: "SELECT COUNT(*) AS [v] FROM [fn_rows]",
      params: [],
      value: [3],
    },
  },
  "count/expr": {
    pg: {
      sql: 'SELECT COUNT("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [3],
    },
    mysql: {
      sql: "SELECT COUNT(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [3],
    },
    sqlite: {
      sql: 'SELECT COUNT("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [3],
    },
    mssql: {
      sql: "SELECT COUNT([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [3],
    },
  },
  countDistinct: {
    pg: {
      sql: 'SELECT COUNT(DISTINCT "s") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mysql: {
      sql: "SELECT COUNT(DISTINCT `s`) AS `v` FROM `fn_rows`",
      params: [],
      value: [2],
    },
    sqlite: {
      sql: 'SELECT COUNT(DISTINCT "s") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mssql: {
      sql: "SELECT COUNT(DISTINCT [s]) AS [v] FROM [fn_rows]",
      params: [],
      value: [2],
    },
  },
  sum: {
    pg: {
      sql: 'SELECT SUM("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [6],
    },
    mysql: {
      sql: "SELECT SUM(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [6],
    },
    sqlite: {
      sql: 'SELECT SUM("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [6],
    },
    mssql: {
      sql: "SELECT SUM([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [6],
    },
  },
  sumDistinct: {
    pg: {
      sql: 'SELECT SUM(DISTINCT "n") AS "v" FROM "fn_rows"',
      params: [],
      value: [6],
    },
    mysql: {
      sql: "SELECT SUM(DISTINCT `n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [6],
    },
    sqlite: {
      sql: 'SELECT SUM(DISTINCT "n") AS "v" FROM "fn_rows"',
      params: [],
      value: [6],
    },
    mssql: {
      sql: "SELECT SUM(DISTINCT [n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [6],
    },
  },
  avg: {
    pg: {
      sql: 'SELECT AVG("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mysql: {
      sql: "SELECT AVG(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [2],
    },
    sqlite: {
      sql: 'SELECT AVG("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mssql: {
      sql: "SELECT AVG([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [2],
    },
  },
  avgDistinct: {
    pg: {
      sql: 'SELECT AVG(DISTINCT "n") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mysql: {
      sql: "SELECT AVG(DISTINCT `n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [2],
    },
    sqlite: {
      sql: 'SELECT AVG(DISTINCT "n") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mssql: {
      sql: "SELECT AVG(DISTINCT [n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [2],
    },
  },
  min: {
    pg: {
      sql: 'SELECT MIN("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [-7],
    },
    mysql: {
      sql: "SELECT MIN(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [-7],
    },
    sqlite: {
      sql: 'SELECT MIN("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [-7],
    },
    mssql: {
      sql: "SELECT MIN([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [-7],
    },
  },
  max: {
    pg: {
      sql: 'SELECT MAX("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [9],
    },
    mysql: {
      sql: "SELECT MAX(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [9],
    },
    sqlite: {
      sql: 'SELECT MAX("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [9],
    },
    mssql: {
      sql: "SELECT MAX([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [9],
    },
  },
  anyValue: {
    pg: {
      sql: 'SELECT ANY_VALUE("id") AS "v" FROM "fn_rows" GROUP BY "id" ORDER BY "id" ASC',
      params: [],
      value: [1, 2, 3],
    },
    mysql: {
      sql: "SELECT ANY_VALUE(`id`) AS `v` FROM `fn_rows` GROUP BY `id` ORDER BY `id` ASC",
      params: [],
      value: [1, 2, 3],
    },
    sqlite: {
      unsupported: "ANY_VALUE",
    },
    mssql: {
      unsupported: "ANY_VALUE",
    },
  },
  grouping: {
    pg: {
      sql: 'SELECT GROUPING("id") AS "v" FROM "fn_rows" GROUP BY "id" ORDER BY "id" ASC',
      params: [],
      value: [0, 0, 0],
    },
    mysql: {
      sql: "SELECT GROUPING(`id`) AS `v` FROM `fn_rows` GROUP BY `id` ORDER BY `id` ASC",
      params: [],
    },
    sqlite: {
      unsupported: "GROUPING",
    },
    mssql: {
      sql: "SELECT GROUPING([id]) AS [v] FROM [fn_rows] GROUP BY [id] ORDER BY [id] ASC",
      params: [],
      value: [0, 0, 0],
    },
  },
  stringAgg: {
    pg: {
      sql: 'SELECT STRING_AGG("s", \',\' ORDER BY "id" ASC) AS "v" FROM "fn_rows"',
      params: [],
      value: ["héllo wörld,abc,abc"],
    },
    mysql: {
      sql: "SELECT /*+ SET_VAR(group_concat_max_len=4294967295) */ GROUP_CONCAT(`s` ORDER BY `id` ASC SEPARATOR ',') AS `v` FROM `fn_rows`",
      params: [],
      value: ["héllo wörld,abc,abc"],
    },
    sqlite: {
      sql: 'SELECT STRING_AGG("s", \',\' ORDER BY "id" ASC) AS "v" FROM "fn_rows"',
      params: [],
      value: ["héllo wörld,abc,abc"],
    },
    mssql: {
      sql: "SELECT STRING_AGG([s], ',') WITHIN GROUP (ORDER BY [id] ASC) AS [v] FROM [fn_rows]",
      params: [],
      value: ["héllo wörld,abc,abc"],
    },
  },
  "stringAgg/desc": {
    pg: {
      sql: 'SELECT STRING_AGG("s", \',\' ORDER BY "id" DESC) AS "v" FROM "fn_rows"',
      params: [],
      value: ["abc,abc,héllo wörld"],
    },
    mysql: {
      sql: "SELECT /*+ SET_VAR(group_concat_max_len=4294967295) */ GROUP_CONCAT(`s` ORDER BY `id` DESC SEPARATOR ',') AS `v` FROM `fn_rows`",
      params: [],
      value: ["abc,abc,héllo wörld"],
    },
    sqlite: {
      sql: 'SELECT STRING_AGG("s", \',\' ORDER BY "id" DESC) AS "v" FROM "fn_rows"',
      params: [],
      value: ["abc,abc,héllo wörld"],
    },
    mssql: {
      sql: "SELECT STRING_AGG([s], ',') WITHIN GROUP (ORDER BY [id] DESC) AS [v] FROM [fn_rows]",
      params: [],
      value: ["abc,abc,héllo wörld"],
    },
  },
  arrayAgg: {
    pg: {
      sql: 'SELECT ARRAY_AGG("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [[-7, 4, 9]],
    },
    mysql: {
      unsupported: "ARRAY_AGG",
    },
    sqlite: {
      unsupported: "ARRAY_AGG",
    },
    mssql: {
      unsupported: "ARRAY_AGG",
    },
  },
  jsonAgg: {
    pg: {
      sql: 'SELECT JSON_AGG("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [[-7, 4, 9]],
    },
    mysql: {
      sql: "SELECT JSON_ARRAYAGG(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [[-7, 4, 9]],
    },
    sqlite: {
      sql: 'SELECT json_group_array("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [[-7, 4, 9]],
    },
    mssql: {
      unsupported: "JSON_AGG",
    },
  },
  filter: {
    pg: {
      sql: 'SELECT COUNT(*) FILTER (WHERE "b") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mysql: {
      sql: "SELECT COUNT(CASE WHEN `b` THEN 1 END) AS `v` FROM `fn_rows`",
      params: [],
      value: [2],
    },
    sqlite: {
      sql: 'SELECT COUNT(*) FILTER (WHERE "b") AS "v" FROM "fn_rows"',
      params: [],
      value: [2],
    },
    mssql: {
      sql: "SELECT COUNT(CASE WHEN ([b] = 1) THEN 1 END) AS [v] FROM [fn_rows]",
      params: [],
      value: [2],
    },
  },
  percentileCont: {
    pg: {
      sql: 'SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY "n" ASC) AS "v" FROM "fn_rows"',
      params: [],
      value: [4],
    },
    mysql: {
      unsupported: "ordered-set aggregates (WITHIN GROUP)",
    },
    sqlite: {
      unsupported: "ordered-set aggregates (WITHIN GROUP)",
    },
    mssql: {
      unsupported: "ordered-set aggregates (WITHIN GROUP)",
    },
  },
  percentileDisc: {
    pg: {
      sql: 'SELECT PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY "n" ASC) AS "v" FROM "fn_rows"',
      params: [],
      value: [4],
    },
    mysql: {
      unsupported: "ordered-set aggregates (WITHIN GROUP)",
    },
    sqlite: {
      unsupported: "ordered-set aggregates (WITHIN GROUP)",
    },
    mssql: {
      unsupported: "ordered-set aggregates (WITHIN GROUP)",
    },
  },
  stddev: {
    pg: {
      sql: 'SELECT STDDEV("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [8.185352772],
    },
    mysql: {
      sql: "SELECT STDDEV_SAMP(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [8.185352772],
    },
    sqlite: {
      unsupported: "STDDEV / STDDEV_POP / STDDEV_SAMP",
    },
    mssql: {
      sql: "SELECT STDEV([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [8.185352772],
    },
  },
  stddevSamp: {
    pg: {
      sql: 'SELECT STDDEV_SAMP("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [8.185352772],
    },
    mysql: {
      sql: "SELECT STDDEV_SAMP(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [8.185352772],
    },
    sqlite: {
      unsupported: "STDDEV / STDDEV_POP / STDDEV_SAMP",
    },
    mssql: {
      sql: "SELECT STDEV([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [8.185352772],
    },
  },
  stddevPop: {
    pg: {
      sql: 'SELECT STDDEV_POP("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [6.683312552],
    },
    mysql: {
      sql: "SELECT STDDEV_POP(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [6.683312552],
    },
    sqlite: {
      unsupported: "STDDEV / STDDEV_POP / STDDEV_SAMP",
    },
    mssql: {
      sql: "SELECT STDEVP([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [6.683312552],
    },
  },
  variance: {
    pg: {
      sql: 'SELECT VARIANCE("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [67],
    },
    mysql: {
      sql: "SELECT VAR_SAMP(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [67],
    },
    sqlite: {
      unsupported: "VARIANCE / VAR_POP / VAR_SAMP",
    },
    mssql: {
      sql: "SELECT VAR([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [67],
    },
  },
  varianceSamp: {
    pg: {
      sql: 'SELECT VAR_SAMP("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [67],
    },
    mysql: {
      sql: "SELECT VAR_SAMP(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [67],
    },
    sqlite: {
      unsupported: "VARIANCE / VAR_POP / VAR_SAMP",
    },
    mssql: {
      sql: "SELECT VAR([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [67],
    },
  },
  variancePop: {
    pg: {
      sql: 'SELECT VAR_POP("n") AS "v" FROM "fn_rows"',
      params: [],
      value: [44.666666667],
    },
    mysql: {
      sql: "SELECT VAR_POP(`n`) AS `v` FROM `fn_rows`",
      params: [],
      value: [44.666666667],
    },
    sqlite: {
      unsupported: "VARIANCE / VAR_POP / VAR_SAMP",
    },
    mssql: {
      sql: "SELECT VARP([n]) AS [v] FROM [fn_rows]",
      params: [],
      value: [44.666666667],
    },
  },
  corr: {
    pg: {
      sql: 'SELECT CORR("n", "x") AS "v" FROM "fn_rows"',
      params: [],
      value: [-0.72349941],
    },
    mysql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    sqlite: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    mssql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
  },
  covarPop: {
    pg: {
      sql: 'SELECT COVAR_POP("n", "x") AS "v" FROM "fn_rows"',
      params: [],
      value: [-7.916666667],
    },
    mysql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    sqlite: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    mssql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
  },
  covarSamp: {
    pg: {
      sql: 'SELECT COVAR_SAMP("n", "x") AS "v" FROM "fn_rows"',
      params: [],
      value: [-11.875],
    },
    mysql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    sqlite: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    mssql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
  },
  regrSlope: {
    pg: {
      sql: 'SELECT REGR_SLOPE("n", "x") AS "v" FROM "fn_rows"',
      params: [],
      value: [-2.953367876],
    },
    mysql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    sqlite: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    mssql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
  },
  regrIntercept: {
    pg: {
      sql: 'SELECT REGR_INTERCEPT("n", "x") AS "v" FROM "fn_rows"',
      params: [],
      value: [3.230569948],
    },
    mysql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    sqlite: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    mssql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
  },
  regrR2: {
    pg: {
      sql: 'SELECT REGR_R2("n", "x") AS "v" FROM "fn_rows"',
      params: [],
      value: [0.523451396],
    },
    mysql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    sqlite: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
    mssql: {
      unsupported: "linear-regression aggregates (CORR / COVAR_* / REGR_*)",
    },
  },
  bitAnd: {
    pg: {
      sql: 'SELECT BIT_AND("id") AS "v" FROM "fn_rows"',
      params: [],
      value: [0],
    },
    mysql: {
      sql: "SELECT BIT_AND(`id`) AS `v` FROM `fn_rows`",
      params: [],
      value: [0],
    },
    sqlite: {
      unsupported: "BIT_AND / BIT_OR aggregates",
    },
    mssql: {
      unsupported: "BIT_AND / BIT_OR aggregates",
    },
  },
  bitOr: {
    pg: {
      sql: 'SELECT BIT_OR("id") AS "v" FROM "fn_rows"',
      params: [],
      value: [3],
    },
    mysql: {
      sql: "SELECT BIT_OR(`id`) AS `v` FROM `fn_rows`",
      params: [],
      value: [3],
    },
    sqlite: {
      unsupported: "BIT_AND / BIT_OR aggregates",
    },
    mssql: {
      unsupported: "BIT_AND / BIT_OR aggregates",
    },
  },
  bitXor: {
    pg: {
      sql: 'SELECT BIT_XOR("id") AS "v" FROM "fn_rows"',
      params: [],
      value: [0],
    },
    mysql: {
      sql: "SELECT BIT_XOR(`id`) AS `v` FROM `fn_rows`",
      params: [],
      value: [0],
    },
    sqlite: {
      unsupported: "BIT_XOR aggregate",
    },
    mssql: {
      unsupported: "BIT_XOR aggregate",
    },
  },
  boolAnd: {
    pg: {
      sql: 'SELECT BOOL_AND("b") AS "v" FROM "fn_rows"',
      params: [],
      value: [0],
    },
    mysql: {
      unsupported: "BOOL_AND / BOOL_OR aggregates",
    },
    sqlite: {
      unsupported: "BOOL_AND / BOOL_OR aggregates",
    },
    mssql: {
      unsupported: "BOOL_AND / BOOL_OR aggregates",
    },
  },
  boolOr: {
    pg: {
      sql: 'SELECT BOOL_OR("b") AS "v" FROM "fn_rows"',
      params: [],
      value: [1],
    },
    mysql: {
      unsupported: "BOOL_AND / BOOL_OR aggregates",
    },
    sqlite: {
      unsupported: "BOOL_AND / BOOL_OR aggregates",
    },
    mssql: {
      unsupported: "BOOL_AND / BOOL_OR aggregates",
    },
  },
  rowNumber: {
    pg: {
      sql: 'SELECT ROW_NUMBER() OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 2, 3],
    },
    mysql: {
      sql: "SELECT ROW_NUMBER() OVER (ORDER BY `id` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 2, 3],
    },
    sqlite: {
      sql: 'SELECT ROW_NUMBER() OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 2, 3],
    },
    mssql: {
      sql: "SELECT ROW_NUMBER() OVER (ORDER BY [id] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [1, 2, 3],
    },
  },
  rank: {
    pg: {
      sql: 'SELECT RANK() OVER (ORDER BY "s" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [3, 1, 1],
    },
    mysql: {
      sql: "SELECT RANK() OVER (ORDER BY `s` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [3, 1, 1],
    },
    sqlite: {
      sql: 'SELECT RANK() OVER (ORDER BY "s" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [3, 1, 1],
    },
    mssql: {
      sql: "SELECT RANK() OVER (ORDER BY [s] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [3, 1, 1],
    },
  },
  denseRank: {
    pg: {
      sql: 'SELECT DENSE_RANK() OVER (ORDER BY "s" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [2, 1, 1],
    },
    mysql: {
      sql: "SELECT DENSE_RANK() OVER (ORDER BY `s` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [2, 1, 1],
    },
    sqlite: {
      sql: 'SELECT DENSE_RANK() OVER (ORDER BY "s" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [2, 1, 1],
    },
    mssql: {
      sql: "SELECT DENSE_RANK() OVER (ORDER BY [s] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [2, 1, 1],
    },
  },
  lag: {
    pg: {
      sql: 'SELECT LAG("n", 1) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [null, -7, 4],
    },
    mysql: {
      sql: "SELECT LAG(`n`, 1) OVER (ORDER BY `id` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [null, -7, 4],
    },
    sqlite: {
      sql: 'SELECT LAG("n", 1) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [null, -7, 4],
    },
    mssql: {
      sql: "SELECT LAG([n], 1) OVER (ORDER BY [id] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [null, -7, 4],
    },
  },
  lead: {
    pg: {
      sql: 'SELECT LEAD("n", 1, 0) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [4, 9, 0],
    },
    mysql: {
      sql: "SELECT LEAD(`n`, 1, 0) OVER (ORDER BY `id` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [4, 9, 0],
    },
    sqlite: {
      sql: 'SELECT LEAD("n", 1, 0) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [4, 9, 0],
    },
    mssql: {
      sql: "SELECT LEAD([n], 1, 0) OVER (ORDER BY [id] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [4, 9, 0],
    },
  },
  ntile: {
    pg: {
      sql: 'SELECT NTILE(2) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 2],
    },
    mysql: {
      sql: "SELECT NTILE(2) OVER (ORDER BY `id` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 1, 2],
    },
    sqlite: {
      sql: 'SELECT NTILE(2) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 2],
    },
    mssql: {
      sql: "SELECT NTILE(2) OVER (ORDER BY [id] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [1, 1, 2],
    },
  },
  firstValue: {
    pg: {
      sql: 'SELECT FIRST_VALUE("n") OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [-7, -7, -7],
    },
    mysql: {
      sql: "SELECT FIRST_VALUE(`n`) OVER (ORDER BY `id` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [-7, -7, -7],
    },
    sqlite: {
      sql: 'SELECT FIRST_VALUE("n") OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [-7, -7, -7],
    },
    mssql: {
      sql: "SELECT FIRST_VALUE([n]) OVER (ORDER BY [id] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [-7, -7, -7],
    },
  },
  lastValue: {
    pg: {
      sql: 'SELECT LAST_VALUE("n") OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [-7, 4, 9],
    },
    mysql: {
      sql: "SELECT LAST_VALUE(`n`) OVER (ORDER BY `id` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [-7, 4, 9],
    },
    sqlite: {
      sql: 'SELECT LAST_VALUE("n") OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [-7, 4, 9],
    },
    mssql: {
      sql: "SELECT LAST_VALUE([n]) OVER (ORDER BY [id] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [-7, 4, 9],
    },
  },
  nthValue: {
    pg: {
      sql: 'SELECT NTH_VALUE("n", 2) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [null, 4, 4],
    },
    mysql: {
      sql: "SELECT NTH_VALUE(`n`, 2) OVER (ORDER BY `id` ASC) AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [null, 4, 4],
    },
    sqlite: {
      sql: 'SELECT NTH_VALUE("n", 2) OVER (ORDER BY "id" ASC) AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [null, 4, 4],
    },
    mssql: {
      unsupported: "NTH_VALUE window function",
    },
  },
  "sqlFn/CURRENT_DATE": {
    pg: {
      sql: 'SELECT CURRENT_DATE AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
    },
    mysql: {
      sql: "SELECT CURRENT_DATE AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
    },
    sqlite: {
      sql: 'SELECT CURRENT_DATE AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
    },
    mssql: {
      sql: "SELECT CAST(CURRENT_TIMESTAMP AS date) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
    },
  },
  "sqlFn/CURRENT_USER": {
    pg: {
      sql: 'SELECT CURRENT_USER AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
    },
    mysql: {
      sql: "SELECT CURRENT_USER AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
    },
    sqlite: {
      unsupported: "CURRENT_USER / SESSION_USER",
    },
    mssql: {
      sql: "SELECT CURRENT_USER AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
    },
  },
  "sqlFn/SESSION_USER": {
    pg: {
      sql: 'SELECT SESSION_USER AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
    },
    mysql: {
      sql: "SELECT SESSION_USER() AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
    },
    sqlite: {
      unsupported: "CURRENT_USER / SESSION_USER",
    },
    mssql: {
      sql: "SELECT SESSION_USER AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
    },
  },
  "sqlFn/SYSTEM_USER": {
    pg: {
      sql: 'SELECT SYSTEM_USER AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
    },
    mysql: {
      sql: "SELECT SYSTEM_USER() AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
    },
    sqlite: {
      unsupported: "SYSTEM_USER",
    },
    mssql: {
      sql: "SELECT SYSTEM_USER AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
    },
  },
  "sqlFn/LOCALTIMESTAMP": {
    pg: {
      sql: 'SELECT LOCALTIMESTAMP AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
    },
    mysql: {
      sql: "SELECT LOCALTIMESTAMP AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
    },
    sqlite: {
      unsupported: "LOCALTIME / LOCALTIMESTAMP",
    },
    mssql: {
      sql: "SELECT CURRENT_TIMESTAMP AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
    },
  },
  "sql/column": {
    pg: {
      sql: 'SELECT upper("s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
    mysql: {
      sql: "SELECT upper(`s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
    sqlite: {
      sql: 'SELECT upper("s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["HéLLO WöRLD"],
    },
    mssql: {
      sql: "SELECT upper([s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
  },
  "sql/ref": {
    pg: {
      sql: 'SELECT upper("s") AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
    mysql: {
      sql: "SELECT upper(`s`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
    sqlite: {
      sql: 'SELECT upper("s") AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["HéLLO WöRLD"],
    },
    mssql: {
      sql: "SELECT upper([s]) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["HÉLLO WÖRLD"],
    },
  },
  "sql/ref-table": {
    pg: {
      sql: 'SELECT "fn_rows"."s" AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["héllo wörld"],
    },
    mysql: {
      sql: "SELECT `fn_rows`.`s` AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["héllo wörld"],
    },
    sqlite: {
      sql: 'SELECT "fn_rows"."s" AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["héllo wörld"],
    },
    mssql: {
      sql: "SELECT [fn_rows].[s] AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["héllo wörld"],
    },
  },
  "sql/value": {
    pg: {
      sql: 'SELECT \'it\'\'s\' AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["it's"],
    },
    mysql: {
      sql: "SELECT 'it''s' AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["it's"],
    },
    sqlite: {
      sql: 'SELECT \'it\'\'s\' AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["it's"],
    },
    mssql: {
      sql: "SELECT N'it''s' AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["it's"],
    },
  },
  "sql/param": {
    pg: {
      sql: 'SELECT upper($1) AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: ["it's", 1],
      value: ["IT'S"],
    },
    mysql: {
      sql: "SELECT upper(?) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["it's", 1],
      value: ["IT'S"],
    },
    sqlite: {
      sql: 'SELECT upper(?) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: ["it's", 1],
      value: ["IT'S"],
    },
    mssql: {
      sql: "SELECT upper(@p0) AS [v] FROM [fn_rows] WHERE ([id] = @p1)",
      params: ["it's", 1],
      value: ["IT'S"],
    },
  },
  "sql/number": {
    pg: {
      sql: 'SELECT 7 + "n" AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0],
    },
    mysql: {
      sql: "SELECT 7 + `n` AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0],
    },
    sqlite: {
      sql: 'SELECT 7 + "n" AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0],
    },
    mssql: {
      sql: "SELECT 7 + [n] AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0],
    },
  },
  "sql/boolean-literal": {
    pg: {
      sql: 'SELECT TRUE AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [1],
    },
    mysql: {
      sql: "SELECT TRUE AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [1],
    },
    sqlite: {
      sql: 'SELECT TRUE AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [1],
    },
    mssql: {
      sql: "SELECT 1 AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [1],
    },
  },
  "sql/nested-param": {
    pg: {
      sql: 'SELECT upper(lower("s") || $1) AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: ["!", 1],
    },
    mysql: {
      sql: "SELECT upper(lower(`s`) || ?) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["!", 1],
    },
    sqlite: {
      sql: 'SELECT upper(lower("s") || ?) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: ["!", 1],
    },
    mssql: {
      sql: "SELECT upper(lower([s]) || @p0) AS [v] FROM [fn_rows] WHERE ([id] = @p1)",
      params: ["!", 1],
    },
  },
  "sql/nested": {
    pg: {
      sql: 'SELECT upper(substring(lower("s"), 2, 3)) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["ÉLL"],
    },
    mysql: {
      sql: "SELECT upper(substring(lower(`s`), 2, 3)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["ÉLL"],
    },
    sqlite: {
      sql: 'SELECT upper(substring(lower("s"), 2, 3)) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["éLL"],
    },
    mssql: {
      sql: "SELECT upper(substring(lower([s]), 2, 3)) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["ÉLL"],
    },
  },
  lpad: {
    pg: {
      sql: 'SELECT lpad(\'ab\', 5, \'xy\') AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["xyxab"],
    },
    mysql: {
      sql: "SELECT LPAD('ab', 5, 'xy') AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["xyxab"],
    },
    sqlite: { unsupported: "lpad() / rpad() is not supported in sqlite 3" },
    mssql: { unsupported: "lpad() / rpad() is not supported in mssql 2022" },
  },
  "lpad/cut": {
    pg: {
      sql: 'SELECT lpad("s", 3, $1) AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: ["*", 1],
      value: ["hél"],
    },
    mysql: {
      sql: "SELECT LPAD(`s`, 3, ?) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["*", 1],
      value: ["hél"],
    },
    sqlite: { unsupported: "lpad() / rpad() is not supported in sqlite 3" },
    mssql: { unsupported: "lpad() / rpad() is not supported in mssql 2022" },
  },
  rpad: {
    pg: {
      sql: 'SELECT rpad("s", 13, $1) AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: ["*", 1],
      value: ["héllo wörld**"],
    },
    mysql: {
      sql: "SELECT RPAD(`s`, 13, ?) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["*", 1],
      value: ["héllo wörld**"],
    },
    sqlite: { unsupported: "lpad() / rpad() is not supported in sqlite 3" },
    mssql: { unsupported: "lpad() / rpad() is not supported in mssql 2022" },
  },
  left: {
    pg: {
      sql: 'SELECT left("s", 3) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["hél"],
    },
    mysql: {
      sql: "SELECT LEFT(`s`, 3) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["hél"],
    },
    sqlite: {
      sql: 'SELECT substr("s", 1, 3) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["hél"],
    },
    mssql: {
      sql: "SELECT LEFT([s], 3) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["hél"],
    },
  },
  "left/zero": {
    pg: {
      sql: 'SELECT left("s", 0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [""],
    },
    mysql: {
      sql: "SELECT LEFT(`s`, 0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [""],
    },
    sqlite: {
      sql: 'SELECT substr("s", 1, 0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [""],
    },
    mssql: {
      sql: "SELECT LEFT([s], 0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [""],
    },
  },
  right: {
    pg: {
      sql: 'SELECT right("s", 3) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["rld"],
    },
    mysql: {
      sql: "SELECT RIGHT(`s`, 3) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["rld"],
    },
    sqlite: {
      sql: 'SELECT substr("s", -3, 3) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["rld"],
    },
    mssql: {
      sql: "SELECT RIGHT([s], 3) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["rld"],
    },
  },
  "right/zero": {
    pg: {
      sql: 'SELECT right("s", 0) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [""],
    },
    mysql: {
      sql: "SELECT RIGHT(`s`, 0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [""],
    },
    sqlite: {
      sql: 'SELECT substr("s", 0, 0) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [""],
    },
    mssql: {
      sql: "SELECT RIGHT([s], 0) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [""],
    },
  },
  "right/longer": {
    pg: {
      sql: 'SELECT right(\'abc\', 9) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["abc"],
    },
    mysql: {
      sql: "SELECT RIGHT('abc', 9) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["abc"],
    },
    sqlite: {
      sql: 'SELECT substr(\'abc\', -9, 9) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: ["abc"],
    },
    mssql: {
      sql: "SELECT RIGHT(N'abc', 9) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["abc"],
    },
  },
  repeat: {
    pg: {
      sql: 'SELECT repeat(\'ab\', 3) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: ["ababab"],
    },
    mysql: {
      sql: "SELECT REPEAT('ab', 3) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: ["ababab"],
    },
    sqlite: { unsupported: "repeat() is not supported in sqlite 3" },
    mssql: {
      sql: "SELECT REPLICATE(N'ab', 3) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: ["ababab"],
    },
  },
  concatWs: {
    pg: {
      sql: 'SELECT concat_ws($1::text, \'a\', "nul", $2::text) AS "v" FROM "fn_rows" WHERE ("id" = $3)',
      params: ["-", "b", 1],
      value: ["a-b"],
    },
    mysql: {
      sql: "SELECT concat_ws(?, 'a', `nul`, ?) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["-", "b", 1],
      value: ["a-b"],
    },
    sqlite: {
      sql: 'SELECT concat_ws(?, \'a\', "nul", ?) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: ["-", "b", 1],
      value: ["a-b"],
    },
    mssql: {
      sql: "SELECT concat_ws(@p0, N'a', [nul], @p1) AS [v] FROM [fn_rows] WHERE ([id] = @p2)",
      params: ["-", "b", 1],
      value: ["a-b"],
    },
  },
  trunc: {
    pg: {
      sql: 'SELECT trunc(("x" * -1)::numeric, 0)::float8 AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [-2],
    },
    mysql: {
      sql: "SELECT TRUNCATE((`x` * -1), 0) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [-2],
    },
    sqlite: {
      sql: 'SELECT trunc(("x" * -1)) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [-2],
    },
    mssql: {
      sql: "SELECT ROUND(([x] * -1), 0, 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [-2],
    },
  },
  "trunc/digits": {
    pg: {
      sql: 'SELECT trunc(("x" + 0.128)::numeric, 1)::float8 AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [2.6],
    },
    mysql: {
      sql: "SELECT TRUNCATE((`x` + 0.128), 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [2.6],
    },
    sqlite: {
      unsupported:
        "trunc() with digits (SQLite's trunc() cuts to a whole number — scale the value, or use round()) is not supported in sqlite",
    },
    mssql: {
      sql: "SELECT ROUND(([x] + 0.128), 1, 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [2.6],
    },
  },
  atan2: {
    pg: {
      sql: 'SELECT atan2(1, 1) AS "v" FROM "fn_rows" WHERE ("id" = $1)',
      params: [1],
      value: [0.785398163],
    },
    mysql: {
      sql: "SELECT atan2(1, 1) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [1],
      value: [0.785398163],
    },
    sqlite: {
      sql: 'SELECT atan2(1, 1) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: [1],
      value: [0.785398163],
    },
    mssql: {
      sql: "SELECT ATN2(1, 1) AS [v] FROM [fn_rows] WHERE ([id] = @p0)",
      params: [1],
      value: [0.785398163],
    },
  },
  random: {
    pg: {
      sql: 'SELECT CASE WHEN ((random() >= 0) AND (random() < 1)) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mysql: {
      sql: "SELECT CASE WHEN ((rand() >= 0) AND (rand() < 1)) THEN 1 ELSE 0 END AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 1, 1],
    },
    sqlite: {
      sql: 'SELECT CASE WHEN (((abs(random() % 1000000007) / 1000000007.0) >= 0) AND ((abs(random() % 1000000007) / 1000000007.0) < 1)) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mssql: { unsupported: "random() is not supported in mssql 2022" },
  },
  "dateDiff/day": {
    pg: {
      sql: 'SELECT ($1::date - "d"::date) AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: ["2025-01-01 00:00:00", 1],
      value: [292],
    },
    mysql: {
      sql: "SELECT DATEDIFF(?, `d`) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["2025-01-01 00:00:00", 1],
      value: [292],
    },
    sqlite: {
      sql: 'SELECT CAST(julianday(date(?)) - julianday(date("d")) AS INTEGER) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: ["2025-01-01 00:00:00", 1],
      value: [292],
    },
    mssql: {
      sql: "SELECT DATEDIFF(day, [d], @p0) AS [v] FROM [fn_rows] WHERE ([id] = @p1)",
      params: ["2025-01-01 00:00:00", 1],
      value: [292],
    },
  },
  "dateDiff/month": {
    pg: {
      sql: 'SELECT ((EXTRACT(YEAR FROM $1::date) * 12 + EXTRACT(MONTH FROM $2::date)) - (EXTRACT(YEAR FROM "d"::date) * 12 + EXTRACT(MONTH FROM "d"::date)))::int4 AS "v" FROM "fn_rows" WHERE ("id" = $3)',
      params: ["2025-01-01 00:00:00", "2025-01-01 00:00:00", 1],
      value: [10],
    },
    mysql: {
      sql: "SELECT (CAST(YEAR(?) * 12 + MONTH(?) AS SIGNED) - CAST(YEAR(`d`) * 12 + MONTH(`d`) AS SIGNED)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["2025-01-01 00:00:00", "2025-01-01 00:00:00", 1],
      value: [10],
    },
    sqlite: {
      sql: 'SELECT ((CAST(strftime(\'%Y\', ?) AS INTEGER) * 12 + CAST(strftime(\'%m\', ?) AS INTEGER)) - (CAST(strftime(\'%Y\', "d") AS INTEGER) * 12 + CAST(strftime(\'%m\', "d") AS INTEGER))) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: ["2025-01-01 00:00:00", "2025-01-01 00:00:00", 1],
      value: [10],
    },
    mssql: {
      sql: "SELECT DATEDIFF(month, [d], @p0) AS [v] FROM [fn_rows] WHERE ([id] = @p1)",
      params: ["2025-01-01 00:00:00", 1],
      value: [10],
    },
  },
  "dateDiff/year": {
    pg: {
      sql: 'SELECT (EXTRACT(YEAR FROM "d"::date) - EXTRACT(YEAR FROM $1::date))::int4 AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: ["2025-01-01 00:00:00", 1],
      value: [-1],
    },
    mysql: {
      sql: "SELECT (CAST(YEAR(`d`) AS SIGNED) - CAST(YEAR(?) AS SIGNED)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["2025-01-01 00:00:00", 1],
      value: [-1],
    },
    sqlite: {
      sql: 'SELECT (CAST(strftime(\'%Y\', "d") AS INTEGER) - CAST(strftime(\'%Y\', ?) AS INTEGER)) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: ["2025-01-01 00:00:00", 1],
      value: [-1],
    },
    mssql: {
      sql: "SELECT DATEDIFF(year, @p0, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p1)",
      params: ["2025-01-01 00:00:00", 1],
      value: [-1],
    },
  },
  "dateDiff/boundary": {
    pg: {
      sql: 'SELECT ((EXTRACT(YEAR FROM $1::date) * 12 + EXTRACT(MONTH FROM $2::date)) - (EXTRACT(YEAR FROM $3::date) * 12 + EXTRACT(MONTH FROM $4::date)))::int4 AS "v" FROM "fn_rows" WHERE ("id" = $5)',
      params: [
        "2024-03-01T00:00:00.000Z",
        "2024-03-01T00:00:00.000Z",
        "2024-02-29T23:59:59.000Z",
        "2024-02-29T23:59:59.000Z",
        1,
      ],
      value: [1],
    },
    mysql: {
      sql: "SELECT (CAST(YEAR(?) * 12 + MONTH(?) AS SIGNED) - CAST(YEAR(?) * 12 + MONTH(?) AS SIGNED)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: [
        "2024-03-01 00:00:00.000",
        "2024-03-01 00:00:00.000",
        "2024-02-29 23:59:59.000",
        "2024-02-29 23:59:59.000",
        1,
      ],
      value: [1],
    },
    sqlite: {
      sql: "SELECT ((CAST(strftime('%Y', ?) AS INTEGER) * 12 + CAST(strftime('%m', ?) AS INTEGER)) - (CAST(strftime('%Y', ?) AS INTEGER) * 12 + CAST(strftime('%m', ?) AS INTEGER))) AS \"v\" FROM \"fn_rows\" WHERE (\"id\" = ?)",
      params: [
        "2024-03-01T00:00:00.000Z",
        "2024-03-01T00:00:00.000Z",
        "2024-02-29T23:59:59.000Z",
        "2024-02-29T23:59:59.000Z",
        1,
      ],
      value: [1],
    },
    mssql: {
      sql: "SELECT DATEDIFF(month, @p0, @p1) AS [v] FROM [fn_rows] WHERE ([id] = @p2)",
      params: ["2024-02-29T23:59:59.000", "2024-03-01T00:00:00.000", 1],
      value: [1],
    },
  },
  jsonContains: {
    pg: {
      sql: 'SELECT CASE WHEN ("j" @> $1::jsonb) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: ['{"a":{"b":1}}'],
      value: [1, 0, 0],
    },
    mysql: {
      sql: "SELECT CASE WHEN JSON_CONTAINS(`j`, ?) THEN 1 ELSE 0 END AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: ['{"a":{"b":1}}'],
      value: [1, 0, 0],
    },
    sqlite: { unsupported: "jsonContains() is not supported in sqlite 3" },
    mssql: { unsupported: "jsonContains() is not supported in mssql 2022" },
  },
  "jsonContains/expression": {
    pg: {
      sql: 'SELECT CASE WHEN ("j" @> "j") THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [],
      value: [1, 1, 1],
    },
    mysql: {
      sql: "SELECT CASE WHEN JSON_CONTAINS(`j`, `j`) THEN 1 ELSE 0 END AS `v` FROM `fn_rows` ORDER BY `id` ASC",
      params: [],
      value: [1, 1, 1],
    },
    sqlite: { unsupported: "jsonContains() is not supported in sqlite 3" },
    mssql: { unsupported: "jsonContains() is not supported in mssql 2022" },
  },
  jsonContainedBy: {
    pg: {
      sql: 'SELECT CASE WHEN ("j" <@ $1::jsonb) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: ['{"a":{"b":1,"c":2},"tags":[2,1],"name":"x"}'],
      value: [1, 1, 1],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  jsonHasKey: {
    pg: {
      sql: 'SELECT CASE WHEN ("j" ? $1) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: ["name"],
      value: [1, 0, 0],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  jsonHasAnyKey: {
    pg: {
      sql: 'SELECT CASE WHEN ("j" ?| $1::text[]) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [["zz", "name"]],
      value: [1, 0, 0],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  jsonHasAllKeys: {
    pg: {
      sql: 'SELECT CASE WHEN ("j" ?& $1::text[]) THEN 1 ELSE 0 END AS "v" FROM "fn_rows" ORDER BY "id" ASC',
      params: [["zz", "name"]],
      value: [0, 0, 0],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  jsonConcat: {
    pg: {
      sql: 'SELECT ("j" || $1::jsonb) AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: ['{"name":"y","z":null}', 1],
      value: [{ a: { b: 1 }, z: null, name: "y", tags: [1, 2] }],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  jsonDeletePath: {
    pg: {
      sql: 'SELECT ("j" #- $1::text[]) AS "v" FROM "fn_rows" WHERE ("id" = $2)',
      params: [["tags", "0"], 1],
      value: [{ a: { b: 1 }, name: "x", tags: [2] }],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  jsonSet: {
    pg: {
      sql: 'SELECT jsonb_set("j", $1::text[], $2::jsonb, true) AS "v" FROM "fn_rows" WHERE ("id" = $3)',
      params: [["a", "b"], "null", 1],
      value: [{ a: { b: null }, name: "x", tags: [1, 2] }],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  "jsonSet/create": {
    pg: {
      sql: 'SELECT jsonb_set("j", $1::text[], $2::jsonb, false) AS "v" FROM "fn_rows" WHERE ("id" = $3)',
      params: [["a", "c"], "[1]", 1],
      value: [{ a: { b: 1 }, name: "x", tags: [1, 2] }],
    },
    mysql: { unsupported: "jsonb operators is not supported in mysql 8" },
    sqlite: { unsupported: "jsonb operators is not supported in sqlite 3" },
    mssql: { unsupported: "jsonb operators is not supported in mssql 2022" },
  },
  "lag/ignoreNulls": {
    pg: { unsupported: "IGNORE NULLS needs PostgreSQL 19 or later; this dialect is 17" },
    mysql: { unsupported: "IGNORE NULLS is not supported in mysql 8" },
    sqlite: { unsupported: "IGNORE NULLS is not supported in sqlite 3" },
    mssql: {
      sql: "SELECT LAG(NULLIF([n], 4)) IGNORE NULLS OVER (ORDER BY [id] ASC) AS [v] FROM [fn_rows] ORDER BY [id] ASC",
      params: [],
      value: [null, -7, -7],
    },
  },
  "dateDiff/month-back": {
    pg: {
      sql: 'SELECT ((EXTRACT(YEAR FROM "d"::date) * 12 + EXTRACT(MONTH FROM "d"::date)) - (EXTRACT(YEAR FROM $1::date) * 12 + EXTRACT(MONTH FROM $2::date)))::int4 AS "v" FROM "fn_rows" WHERE ("id" = $3)',
      params: ["2025-01-01 00:00:00", "2025-01-01 00:00:00", 1],
      value: [-10],
    },
    mysql: {
      sql: "SELECT (CAST(YEAR(`d`) * 12 + MONTH(`d`) AS SIGNED) - CAST(YEAR(?) * 12 + MONTH(?) AS SIGNED)) AS `v` FROM `fn_rows` WHERE (`id` = ?)",
      params: ["2025-01-01 00:00:00", "2025-01-01 00:00:00", 1],
      value: [-10],
    },
    sqlite: {
      sql: 'SELECT ((CAST(strftime(\'%Y\', "d") AS INTEGER) * 12 + CAST(strftime(\'%m\', "d") AS INTEGER)) - (CAST(strftime(\'%Y\', ?) AS INTEGER) * 12 + CAST(strftime(\'%m\', ?) AS INTEGER))) AS "v" FROM "fn_rows" WHERE ("id" = ?)',
      params: ["2025-01-01 00:00:00", "2025-01-01 00:00:00", 1],
      value: [-10],
    },
    mssql: {
      sql: "SELECT DATEDIFF(month, @p0, [d]) AS [v] FROM [fn_rows] WHERE ([id] = @p1)",
      params: ["2025-01-01 00:00:00", 1],
      value: [-10],
    },
  },
}
