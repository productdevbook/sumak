import { describe, expect, it } from "vitest"

import { column, val } from "../../src/query/expression.ts"
import type { Expression } from "../../src/query/expression.ts"
import * as f from "../../src/query/functions.ts"
import { sql } from "../../src/query/sql.ts"
import { expectSql, roots } from "./functions-fixture.ts"

const tags = column<string[] | null>("tags")

// A dialect that a function's type already refuses is asserted only where the printer also refuses it.
describe("SQL functions per dialect", () => {
  describe("conditional", () => {
    it("coalesce with a plain fallback", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.coalesce(e.label, "none") })),
        {
          pg: ['SELECT COALESCE("label", $1) AS "x" FROM "events"', ["none"]],
          mysql: ["SELECT COALESCE(`label`, ?) AS `x` FROM `events`", ["none"]],
          sqlite: ['SELECT COALESCE("label", ?) AS "x" FROM "events"', ["none"]],
          mssql: ["SELECT COALESCE([label], @p0) AS [x] FROM [events]", ["none"]],
        },
      )
    })

    it("coalesce of two columns", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.coalesce(e.label, e.name) })),
        {
          pg: ['SELECT COALESCE("label", "name") AS "x" FROM "events"'],
          mysql: ["SELECT COALESCE(`label`, `name`) AS `x` FROM `events`"],
          sqlite: ['SELECT COALESCE("label", "name") AS "x" FROM "events"'],
          mssql: ["SELECT COALESCE([label], [name]) AS [x] FROM [events]"],
        },
      )
    })

    it("nullif", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.nullif(e.score, 0) })),
        {
          pg: ['SELECT NULLIF("score", $1) AS "x" FROM "events"', [0]],
          mysql: ["SELECT NULLIF(`score`, ?) AS `x` FROM `events`", [0]],
          sqlite: ['SELECT NULLIF("score", ?) AS "x" FROM "events"', [0]],
          mssql: ["SELECT NULLIF([score], @p0) AS [x] FROM [events]", [0]],
        },
      )
    })

    it("greatest", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.greatest(e.score, e.points, 10) })),
        {
          pg: ['SELECT GREATEST("score", "points", $1) AS "x" FROM "events"', [10]],
          mysql: ["SELECT GREATEST(`score`, `points`, ?) AS `x` FROM `events`", [10]],
          sqlite: ['SELECT MAX("score", "points", ?) AS "x" FROM "events"', [10]],
          mssql: ["SELECT GREATEST([score], [points], @p0) AS [x] FROM [events]", [10]],
        },
      )
    })

    it("least", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.least(e.points, 10) })),
        {
          pg: ['SELECT LEAST("points", $1) AS "x" FROM "events"', [10]],
          mysql: ["SELECT LEAST(`points`, ?) AS `x` FROM `events`", [10]],
          sqlite: ['SELECT MIN("points", ?) AS "x" FROM "events"', [10]],
          mssql: ["SELECT LEAST([points], @p0) AS [x] FROM [events]", [10]],
        },
      )
    })

    it("case_ with else", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({
            x: f.case_().when(e.active.eq(true), "on").else_("off").end(),
          })),
        {
          pg: [
            'SELECT CASE WHEN ("active" = $1) THEN $2 ELSE $3 END AS "x" FROM "events"',
            [true, "on", "off"],
          ],
          mysql: [
            "SELECT CASE WHEN (`active` = ?) THEN ? ELSE ? END AS `x` FROM `events`",
            [true, "on", "off"],
          ],
          sqlite: [
            'SELECT CASE WHEN ("active" = ?) THEN ? ELSE ? END AS "x" FROM "events"',
            [1, "on", "off"],
          ],
          mssql: [
            "SELECT CASE WHEN ([active] = @p0) THEN @p1 ELSE @p2 END AS [x] FROM [events]",
            [true, "on", "off"],
          ],
        },
      )
    })

    it("case_ without else", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.case_().when(e.points.gt(10), 1).end() })),
        {
          pg: ['SELECT CASE WHEN ("points" > $1) THEN $2::int4 END AS "x" FROM "events"', [10, 1]],
          mysql: ["SELECT CASE WHEN (`points` > ?) THEN ? END AS `x` FROM `events`", [10, 1]],
          sqlite: ['SELECT CASE WHEN ("points" > ?) THEN ? END AS "x" FROM "events"', [10, 1]],
          mssql: ["SELECT CASE WHEN ([points] > @p0) THEN @p1 END AS [x] FROM [events]", [10, 1]],
        },
      )
    })

    it("caseOn", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({
            x: f.caseOn(e.name).when("a", 1).when("b", 2).else_(0).end(),
          })),
        {
          pg: [
            'SELECT CASE "name" WHEN $1 THEN $2::int4 WHEN $3 THEN $4::int4 ELSE $5::int4 END AS "x" FROM "events"',
            ["a", 1, "b", 2, 0],
          ],
          mysql: [
            "SELECT CASE `name` WHEN ? THEN ? WHEN ? THEN ? ELSE ? END AS `x` FROM `events`",
            ["a", 1, "b", 2, 0],
          ],
          sqlite: [
            'SELECT CASE "name" WHEN ? THEN ? WHEN ? THEN ? ELSE ? END AS "x" FROM "events"',
            ["a", 1, "b", 2, 0],
          ],
          mssql: [
            "SELECT CASE [name] WHEN @p0 THEN @p1 WHEN @p2 THEN @p3 ELSE @p4 END AS [x] FROM [events]",
            ["a", 1, "b", 2, 0],
          ],
        },
      )
    })
  })

  describe("aggregate", () => {
    it("count()", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.count() })), {
        pg: ['SELECT COUNT(*) AS "x" FROM "events"'],
        mysql: ["SELECT COUNT(*) AS `x` FROM `events`"],
        sqlite: ['SELECT COUNT(*) AS "x" FROM "events"'],
        mssql: ["SELECT COUNT(*) AS [x] FROM [events]"],
      })
    })

    it("count(column)", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.count(e.label) })),
        {
          pg: ['SELECT COUNT("label") AS "x" FROM "events"'],
          mysql: ["SELECT COUNT(`label`) AS `x` FROM `events`"],
          sqlite: ['SELECT COUNT("label") AS "x" FROM "events"'],
          mssql: ["SELECT COUNT([label]) AS [x] FROM [events]"],
        },
      )
    })

    it("count distinct", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.count(e.label, { distinct: true }) })),
        {
          pg: ['SELECT COUNT(DISTINCT "label") AS "x" FROM "events"'],
          mysql: ["SELECT COUNT(DISTINCT `label`) AS `x` FROM `events`"],
          sqlite: ['SELECT COUNT(DISTINCT "label") AS "x" FROM "events"'],
          mssql: ["SELECT COUNT(DISTINCT [label]) AS [x] FROM [events]"],
        },
      )
    })

    it("sum", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.sum(e.score) })), {
        pg: ['SELECT SUM("score") AS "x" FROM "events"'],
        mysql: ["SELECT SUM(`score`) AS `x` FROM `events`"],
        sqlite: ['SELECT SUM("score") AS "x" FROM "events"'],
        mssql: ["SELECT SUM([score]) AS [x] FROM [events]"],
      })
    })

    it("sum distinct", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.sum(e.score, { distinct: true }) })),
        {
          pg: ['SELECT SUM(DISTINCT "score") AS "x" FROM "events"'],
          mysql: ["SELECT SUM(DISTINCT `score`) AS `x` FROM `events`"],
          sqlite: ['SELECT SUM(DISTINCT "score") AS "x" FROM "events"'],
          mssql: ["SELECT SUM(DISTINCT [score]) AS [x] FROM [events]"],
        },
      )
    })

    it("avg", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.avg(e.points) })), {
        pg: ['SELECT AVG("points") AS "x" FROM "events"'],
        mysql: ["SELECT AVG(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT AVG("points") AS "x" FROM "events"'],
        mssql: ["SELECT AVG([points]) AS [x] FROM [events]"],
      })
    })

    it("avg distinct", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.avg(e.points, { distinct: true }) })),
        {
          pg: ['SELECT AVG(DISTINCT "points") AS "x" FROM "events"'],
          mysql: ["SELECT AVG(DISTINCT `points`) AS `x` FROM `events`"],
          sqlite: ['SELECT AVG(DISTINCT "points") AS "x" FROM "events"'],
          mssql: ["SELECT AVG(DISTINCT [points]) AS [x] FROM [events]"],
        },
      )
    })

    it("min", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.min(e.points) })), {
        pg: ['SELECT MIN("points") AS "x" FROM "events"'],
        mysql: ["SELECT MIN(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT MIN("points") AS "x" FROM "events"'],
        mssql: ["SELECT MIN([points]) AS [x] FROM [events]"],
      })
    })

    it("max", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.max(e.name) })), {
        pg: ['SELECT MAX("name") AS "x" FROM "events"'],
        mysql: ["SELECT MAX(`name`) AS `x` FROM `events`"],
        sqlite: ['SELECT MAX("name") AS "x" FROM "events"'],
        mssql: ["SELECT MAX([name]) AS [x] FROM [events]"],
      })
    })

    it("anyValue", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.anyValue(e.name) })),
        {
          pg: ['SELECT ANY_VALUE("name") AS "x" FROM "events"'],
          mysql: ["SELECT ANY_VALUE(`name`) AS `x` FROM `events`"],
          sqlite: { throws: "ANY_VALUE is not supported in sqlite" },
          mssql: { throws: "ANY_VALUE is not supported in mssql" },
        },
      )
    })

    it("stringAgg", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.stringAgg(e.name, ", ") })),
        {
          pg: ['SELECT STRING_AGG("name", \', \') AS "x" FROM "events"'],
          mssql: ["SELECT STRING_AGG([name], ', ') AS [x] FROM [events]"],
        },
      )
    })

    it("stringAgg ordered", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.stringAgg(e.name, ", ").orderBy(e.name.desc()) })),
        {
          pg: ['SELECT STRING_AGG("name", \', \' ORDER BY "name" DESC) AS "x" FROM "events"'],
          mssql: [
            "SELECT STRING_AGG([name], ', ') WITHIN GROUP (ORDER BY [name] DESC) AS [x] FROM [events]",
          ],
        },
      )
    })

    it("arrayAgg", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.arrayAgg(e.points) })),
        {
          pg: ['SELECT ARRAY_AGG("points") AS "x" FROM "events"'],
        },
      )
    })

    it("jsonAgg", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.jsonAgg(e.points) })),
        {
          pg: ['SELECT JSON_AGG("points") AS "x" FROM "events"'],
        },
      )
    })

    it("count filtered", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.count().filter(e.active.eq(true)) })),
        {
          pg: ['SELECT COUNT(*) FILTER (WHERE ("active" = $1)) AS "x" FROM "events"', [true]],
          mysql: ["SELECT COUNT(CASE WHEN (`active` = ?) THEN 1 END) AS `x` FROM `events`", [true]],
          sqlite: ['SELECT COUNT(*) FILTER (WHERE ("active" = ?)) AS "x" FROM "events"', [1]],
          mssql: [
            "SELECT COUNT(CASE WHEN ([active] = @p0) THEN 1 END) AS [x] FROM [events]",
            [true],
          ],
        },
      )
    })

    it("percentileCont", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.percentileCont(0.5).withinGroup(e.points.asc()) })),
        {
          pg: [
            'SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY "points" ASC) AS "x" FROM "events"',
          ],
          mysql: { throws: "ordered-set aggregates (WITHIN GROUP) is not supported in mysql" },
          sqlite: { throws: "ordered-set aggregates (WITHIN GROUP) is not supported in sq" },
          mssql: { throws: "ordered-set aggregates (WITHIN GROUP) is not supported in mssql" },
        },
      )
    })

    it("percentileDisc", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.percentileDisc(0.9).withinGroup(e.points.asc()) })),
        {
          pg: [
            'SELECT PERCENTILE_DISC(0.9) WITHIN GROUP (ORDER BY "points" ASC) AS "x" FROM "events"',
          ],
          mysql: { throws: "ordered-set aggregates (WITHIN GROUP) is not supported in mysql" },
          sqlite: { throws: "ordered-set aggregates (WITHIN GROUP) is not supported in sq" },
          mssql: { throws: "ordered-set aggregates (WITHIN GROUP) is not supported in mssql" },
        },
      )
    })
  })

  describe("statistics", () => {
    it("stddev", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.stddev(e.points) })),
        {
          pg: ['SELECT STDDEV("points") AS "x" FROM "events"'],
          mysql: ["SELECT STDDEV_SAMP(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "STDDEV / STDDEV_POP / STDDEV_SAMP is not supported in sqlite" },
          mssql: ["SELECT STDEV([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("stddevSamp", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.stddevSamp(e.points) })),
        {
          pg: ['SELECT STDDEV_SAMP("points") AS "x" FROM "events"'],
          mysql: ["SELECT STDDEV_SAMP(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "STDDEV / STDDEV_POP / STDDEV_SAMP is not supported in sqlite" },
          mssql: ["SELECT STDEV([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("stddevPop", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.stddevPop(e.points) })),
        {
          pg: ['SELECT STDDEV_POP("points") AS "x" FROM "events"'],
          mysql: ["SELECT STDDEV_POP(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "STDDEV / STDDEV_POP / STDDEV_SAMP is not supported in sqlite" },
          mssql: ["SELECT STDEVP([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("variance", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.variance(e.points) })),
        {
          pg: ['SELECT VARIANCE("points") AS "x" FROM "events"'],
          mysql: ["SELECT VAR_SAMP(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "VARIANCE / VAR_POP / VAR_SAMP is not supported in sqlite" },
          mssql: ["SELECT VAR([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("varianceSamp", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.varianceSamp(e.points) })),
        {
          pg: ['SELECT VAR_SAMP("points") AS "x" FROM "events"'],
          mysql: ["SELECT VAR_SAMP(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "VARIANCE / VAR_POP / VAR_SAMP is not supported in sqlite" },
          mssql: ["SELECT VAR([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("variancePop", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.variancePop(e.points) })),
        {
          pg: ['SELECT VAR_POP("points") AS "x" FROM "events"'],
          mysql: ["SELECT VAR_POP(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "VARIANCE / VAR_POP / VAR_SAMP is not supported in sqlite" },
          mssql: ["SELECT VARP([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("corr", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.corr(e.points, e.score) })),
        {
          pg: ['SELECT CORR("points", "score") AS "x" FROM "events"'],
          mysql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          sqlite: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          mssql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
        },
      )
    })

    it("covarPop", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.covarPop(e.points, e.score) })),
        {
          pg: ['SELECT COVAR_POP("points", "score") AS "x" FROM "events"'],
          mysql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          sqlite: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          mssql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
        },
      )
    })

    it("covarSamp", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.covarSamp(e.points, e.score) })),
        {
          pg: ['SELECT COVAR_SAMP("points", "score") AS "x" FROM "events"'],
          mysql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          sqlite: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          mssql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
        },
      )
    })

    it("regrSlope", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.regrSlope(e.points, e.score) })),
        {
          pg: ['SELECT REGR_SLOPE("points", "score") AS "x" FROM "events"'],
          mysql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          sqlite: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          mssql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
        },
      )
    })

    it("regrIntercept", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.regrIntercept(e.points, e.score) })),
        {
          pg: ['SELECT REGR_INTERCEPT("points", "score") AS "x" FROM "events"'],
          mysql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          sqlite: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          mssql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
        },
      )
    })

    it("regrR2", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.regrR2(e.points, e.score) })),
        {
          pg: ['SELECT REGR_R2("points", "score") AS "x" FROM "events"'],
          mysql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          sqlite: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
          mssql: { throws: "linear-regression aggregates (CORR / COVAR_* / REGR_*) is no" },
        },
      )
    })

    it("bitAnd", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.bitAnd(e.points) })),
        {
          pg: ['SELECT BIT_AND("points") AS "x" FROM "events"'],
          mysql: ["SELECT BIT_AND(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "BIT_AND / BIT_OR aggregates is not supported in sqlite" },
          mssql: { throws: "BIT_AND / BIT_OR aggregates is not supported in mssql" },
        },
      )
    })

    it("bitOr", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.bitOr(e.points) })),
        {
          pg: ['SELECT BIT_OR("points") AS "x" FROM "events"'],
          mysql: ["SELECT BIT_OR(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "BIT_AND / BIT_OR aggregates is not supported in sqlite" },
          mssql: { throws: "BIT_AND / BIT_OR aggregates is not supported in mssql" },
        },
      )
    })

    it("bitXor", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.bitXor(e.points) })),
        {
          pg: ['SELECT BIT_XOR("points") AS "x" FROM "events"'],
          mysql: ["SELECT BIT_XOR(`points`) AS `x` FROM `events`"],
          sqlite: { throws: "BIT_XOR aggregate is not supported in sqlite" },
          mssql: { throws: "BIT_XOR aggregate is not supported in mssql" },
        },
      )
    })

    it("boolAnd", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.boolAnd(e.active) })),
        {
          pg: ['SELECT BOOL_AND("active") AS "x" FROM "events"'],
          mysql: { throws: "BOOL_AND / BOOL_OR aggregates is not supported in mysql" },
          sqlite: { throws: "BOOL_AND / BOOL_OR aggregates is not supported in sqlite" },
          mssql: { throws: "BOOL_AND / BOOL_OR aggregates is not supported in mssql" },
        },
      )
    })

    it("boolOr", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.boolOr(e.active) })),
        {
          pg: ['SELECT BOOL_OR("active") AS "x" FROM "events"'],
          mysql: { throws: "BOOL_AND / BOOL_OR aggregates is not supported in mysql" },
          sqlite: { throws: "BOOL_AND / BOOL_OR aggregates is not supported in sqlite" },
          mssql: { throws: "BOOL_AND / BOOL_OR aggregates is not supported in mssql" },
        },
      )
    })
  })

  describe("window", () => {
    it("rowNumber", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({
            x: f.rowNumber().over({ partitionBy: [e.active], orderBy: [e.points.desc()] }),
          })),
        {
          pg: [
            'SELECT ROW_NUMBER() OVER (PARTITION BY "active" ORDER BY "points" DESC) AS "x" FROM "events"',
          ],
          mysql: [
            "SELECT ROW_NUMBER() OVER (PARTITION BY `active` ORDER BY `points` DESC) AS `x` FROM `events`",
          ],
          sqlite: [
            'SELECT ROW_NUMBER() OVER (PARTITION BY "active" ORDER BY "points" DESC) AS "x" FROM "events"',
          ],
          mssql: [
            "SELECT ROW_NUMBER() OVER (PARTITION BY [active] ORDER BY [points] DESC) AS [x] FROM [events]",
          ],
        },
      )
    })

    it("rank", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.rank().over({ orderBy: [e.points] }) })),
        {
          pg: ['SELECT RANK() OVER (ORDER BY "points" ASC) AS "x" FROM "events"'],
          mysql: ["SELECT RANK() OVER (ORDER BY `points` ASC) AS `x` FROM `events`"],
          sqlite: ['SELECT RANK() OVER (ORDER BY "points" ASC) AS "x" FROM "events"'],
          mssql: ["SELECT RANK() OVER (ORDER BY [points] ASC) AS [x] FROM [events]"],
        },
      )
    })

    it("denseRank", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.denseRank().over({ orderBy: [e.points] }) })),
        {
          pg: ['SELECT DENSE_RANK() OVER (ORDER BY "points" ASC) AS "x" FROM "events"'],
          mysql: ["SELECT DENSE_RANK() OVER (ORDER BY `points` ASC) AS `x` FROM `events`"],
          sqlite: ['SELECT DENSE_RANK() OVER (ORDER BY "points" ASC) AS "x" FROM "events"'],
          mssql: ["SELECT DENSE_RANK() OVER (ORDER BY [points] ASC) AS [x] FROM [events]"],
        },
      )
    })

    it("ntile", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.ntile(4).over({ orderBy: [e.points] }) })),
        {
          pg: ['SELECT NTILE(4) OVER (ORDER BY "points" ASC) AS "x" FROM "events"'],
          mysql: ["SELECT NTILE(4) OVER (ORDER BY `points` ASC) AS `x` FROM `events`"],
          sqlite: ['SELECT NTILE(4) OVER (ORDER BY "points" ASC) AS "x" FROM "events"'],
          mssql: ["SELECT NTILE(4) OVER (ORDER BY [points] ASC) AS [x] FROM [events]"],
        },
      )
    })

    it("lag", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.lag(e.points, 1).over({ orderBy: [e.id] }) })),
        {
          pg: ['SELECT LAG("points", 1) OVER (ORDER BY "id" ASC) AS "x" FROM "events"'],
          mysql: ["SELECT LAG(`points`, 1) OVER (ORDER BY `id` ASC) AS `x` FROM `events`"],
          sqlite: ['SELECT LAG("points", 1) OVER (ORDER BY "id" ASC) AS "x" FROM "events"'],
          mssql: ["SELECT LAG([points], 1) OVER (ORDER BY [id] ASC) AS [x] FROM [events]"],
        },
      )
    })

    it("lead with a default", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.lead(e.points, 1, 0).over({ orderBy: [e.id] }) })),
        {
          pg: ['SELECT LEAD("points", 1, $1) OVER (ORDER BY "id" ASC) AS "x" FROM "events"', [0]],
          mysql: ["SELECT LEAD(`points`, 1, ?) OVER (ORDER BY `id` ASC) AS `x` FROM `events`", [0]],
          sqlite: [
            'SELECT LEAD("points", 1, ?) OVER (ORDER BY "id" ASC) AS "x" FROM "events"',
            [0],
          ],
          mssql: [
            "SELECT LEAD([points], 1, @p0) OVER (ORDER BY [id] ASC) AS [x] FROM [events]",
            [0],
          ],
        },
      )
    })

    it("firstValue", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({
            x: f.firstValue(e.points).over({ partitionBy: [e.active], orderBy: [e.id] }),
          })),
        {
          pg: [
            'SELECT FIRST_VALUE("points") OVER (PARTITION BY "active" ORDER BY "id" ASC) AS "x" FROM "events"',
          ],
          mysql: [
            "SELECT FIRST_VALUE(`points`) OVER (PARTITION BY `active` ORDER BY `id` ASC) AS `x` FROM `events`",
          ],
          sqlite: [
            'SELECT FIRST_VALUE("points") OVER (PARTITION BY "active" ORDER BY "id" ASC) AS "x" FROM "events"',
          ],
          mssql: [
            "SELECT FIRST_VALUE([points]) OVER (PARTITION BY [active] ORDER BY [id] ASC) AS [x] FROM [events]",
          ],
        },
      )
    })

    it("lastValue", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.lastValue(e.points).over({ orderBy: [e.id] }) })),
        {
          pg: ['SELECT LAST_VALUE("points") OVER (ORDER BY "id" ASC) AS "x" FROM "events"'],
          mysql: ["SELECT LAST_VALUE(`points`) OVER (ORDER BY `id` ASC) AS `x` FROM `events`"],
          sqlite: ['SELECT LAST_VALUE("points") OVER (ORDER BY "id" ASC) AS "x" FROM "events"'],
          mssql: ["SELECT LAST_VALUE([points]) OVER (ORDER BY [id] ASC) AS [x] FROM [events]"],
        },
      )
    })

    it("nthValue", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.nthValue(e.points, 2).over({ orderBy: [e.id] }) })),
        {
          pg: ['SELECT NTH_VALUE("points", 2) OVER (ORDER BY "id" ASC) AS "x" FROM "events"'],
          mysql: ["SELECT NTH_VALUE(`points`, 2) OVER (ORDER BY `id` ASC) AS `x` FROM `events`"],
          sqlite: ['SELECT NTH_VALUE("points", 2) OVER (ORDER BY "id" ASC) AS "x" FROM "events"'],
          mssql: { throws: "NTH_VALUE window function is not supported in mssql" },
        },
      )
    })

    it("running sum with a frame", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({
            x: f.sum(e.points).over({
              orderBy: [e.id],
              frame: {
                kind: "ROWS",
                start: { type: "unbounded_preceding" },
                end: { type: "current_row" },
              },
            }),
          })),
        {
          pg: [
            'SELECT SUM("points") OVER (ORDER BY "id" ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS "x" FROM "events"',
          ],
          mysql: [
            "SELECT SUM(`points`) OVER (ORDER BY `id` ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS `x` FROM `events`",
          ],
          sqlite: [
            'SELECT SUM("points") OVER (ORDER BY "id" ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS "x" FROM "events"',
          ],
          mssql: [
            "SELECT SUM([points]) OVER (ORDER BY [id] ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS [x] FROM [events]",
          ],
        },
      )
    })
  })

  describe("string", () => {
    it("upper", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.upper(e.name) })), {
        pg: ['SELECT UPPER("name") AS "x" FROM "events"'],
        mysql: ["SELECT UPPER(`name`) AS `x` FROM `events`"],
        sqlite: ['SELECT UPPER("name") AS "x" FROM "events"'],
        mssql: ["SELECT UPPER([name]) AS [x] FROM [events]"],
      })
    })

    it("lower", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.lower(e.label) })),
        {
          pg: ['SELECT LOWER("label") AS "x" FROM "events"'],
          mysql: ["SELECT LOWER(`label`) AS `x` FROM `events`"],
          sqlite: ['SELECT LOWER("label") AS "x" FROM "events"'],
          mssql: ["SELECT LOWER([label]) AS [x] FROM [events]"],
        },
      )
    })

    it("concat", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.concat(e.name, " - ", e.label) })),
        {
          pg: ['SELECT CONCAT("name", $1::text, "label") AS "x" FROM "events"', [" - "]],
          mysql: ["SELECT CONCAT(`name`, ?, `label`) AS `x` FROM `events`", [" - "]],
          sqlite: ['SELECT CONCAT("name", ?, "label") AS "x" FROM "events"', [" - "]],
          mssql: ["SELECT CONCAT([name], @p0, [label]) AS [x] FROM [events]", [" - "]],
        },
      )
    })

    it("concat tells PostgreSQL the type of each value, which it cannot find", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(() => ({ x: f.concat("a", val<any>(5), val<any>(true)) })),
        {
          pg: [
            'SELECT CONCAT($1::text, $2::int4, $3::boolean) AS "x" FROM "events"',
            ["a", 5, true],
          ],
          mysql: ["SELECT CONCAT(?, ?, ?) AS `x` FROM `events`", ["a", 5, true]],
          sqlite: ['SELECT CONCAT(?, ?, ?) AS "x" FROM "events"', ["a", 5, 1]],
          mssql: ["SELECT CONCAT(@p0, @p1, @p2) AS [x] FROM [events]", ["a", 5, true]],
        },
      )
    })

    it("the functions of any type tell PostgreSQL the type of each value", () => {
      const sent = (x: Expression<unknown>) => roots.pg.selectFrom("events").select({ x }).toSQL()
      const at = new Date("2026-01-02T03:04:05Z")
      const table: [Expression<unknown>, string][] = [
        [
          f.jsonBuildObject({ a: "a", b: 1, c: 1.5, d: true, e: null, f: at, g: 7n, h: [1, 2] }),
          "JSON_BUILD_OBJECT('a', $1::text, 'b', $2::int4, 'c', $3::float8, 'd', $4::boolean, 'e', $5::text, 'f', $6::timestamptz, 'g', $7::int8, 'h', $8::int4[])",
        ],
        [f.jsonBuildObject({ a: sql.json({ b: 1 }) }), "JSON_BUILD_OBJECT('a', $1::jsonb)"],
        [f.toJson("a"), "TO_JSON($1::text)"],
        [f.jsonAgg(1), "JSON_AGG($1::int4)"],
        [f.arrayAgg("a"), "ARRAY_AGG($1::text)"],
        [f.count(1), "COUNT($1::int4)"],
        [f.sqlFn("jsonb_build_array", 1, "a"), "jsonb_build_array($1::int4, $2::text)"],
        [f.sqlFn("format", "%s", 1), "format($1::text, $2::int4)"],
      ]
      for (const [x, text] of table) {
        expect(sent(x).sql).toBe(`SELECT ${text} AS "x" FROM "events"`)
      }
    })

    it("values alone take one type from each other on PostgreSQL, text aside", () => {
      const sent = (x: Expression<unknown>) => roots.pg.selectFrom("events").select({ x }).toSQL()
      const table: [Expression<unknown>, string][] = [
        [f.greatest(9, 10), "GREATEST($1::int4, $2::int4)"],
        [f.least(9, 1.5), "LEAST($1::float8, $2::float8)"],
        [f.coalesce(null, true), "COALESCE($1::boolean, $2::boolean)"],
        [f.nullif(1, 1), "NULLIF($1::int4, $2::int4)"],
        [f.coalesce("a", "b"), "COALESCE($1, $2)"],
        [f.array([1, 2]), "ARRAY[$1::int4, $2::int4]"],
        [f.array(["a", "b"]), "ARRAY[$1, $2]"],
      ]
      for (const [x, text] of table) {
        expect(sent(x).sql).toBe(`SELECT ${text} AS "x" FROM "events"`)
      }
    })

    it("values alone beside a column get number types that lose no digit of it on PostgreSQL", () => {
      const where = (condition: Expression<boolean>) =>
        roots.pg
          .selectFrom("events")
          .select("id")
          .where(() => condition)
          .toSQL().sql
      const score = column<number>("score")
      const table: [Expression<boolean>, string][] = [
        [score.gt(f.greatest(1, 1.5)), '"score" > GREATEST($1::numeric, $2::numeric)'],
        [score.eq(f.greatest(1, 3e9)), '"score" = GREATEST($1::int8, $2::int8)'],
        [score.eq(f.greatest(1, 1e300)), '"score" = GREATEST($1::numeric, $2::numeric)'],
        [score.eq(f.greatest(1, 2)), '"score" = GREATEST($1::int4, $2::int4)'],
        [score.eq(f.anyOf(f.array([1.5, 2]))), '"score" = ANY (ARRAY[$1::numeric, $2::numeric])'],
        [
          score.between(f.least(1, 1.5), f.greatest(2, 2.5)),
          '"score" BETWEEN LEAST($1::numeric, $2::numeric) AND GREATEST($3::numeric, $4::numeric)',
        ],
        [score.gt(f.greatest(score, 1.5)), '"score" > GREATEST("score", $1)'],
      ]
      for (const [condition, text] of table) {
        expect(where(condition)).toBe(`SELECT "id" FROM "events" WHERE (${text})`)
      }
    })

    it("a bigint beside a fraction is not rounded on PostgreSQL", () => {
      const x = f.greatest(2n ** 60n + 1n, 1.5)
      expect(roots.pg.selectFrom("events").select({ x }).toSQL().sql).toBe(
        'SELECT GREATEST($1::numeric, $2::numeric) AS "x" FROM "events"',
      )
    })

    it("values alone under a cast are read by the cast on PostgreSQL", () => {
      const sent = (x: Expression<unknown>) => roots.pg.selectFrom("events").select({ x }).toSQL()
      const at = new Date("2026-01-02T03:04:05Z")
      const table: [Expression<unknown>, string][] = [
        [f.coalesce(1.5, null).cast("numeric"), "CAST(COALESCE($1, $2) AS numeric)"],
        [f.coalesce(at, null).cast("timestamp"), "CAST(COALESCE($1, $2) AS timestamp)"],
        [f.array([at]).cast("timestamp[]"), "CAST(ARRAY[$1] AS timestamp[])"],
        [f.greatest(1.5, 2).cast("numeric"), "CAST(GREATEST($1::numeric, $2::numeric) AS numeric)"],
        [f.greatest(at, at).cast("timestamp"), "CAST(GREATEST($1, $2) AS timestamp)"],
        [f.round(f.coalesce(1.25, 2), 1), "ROUND(COALESCE($1, $2)::numeric, 1)::float8"],
      ]
      for (const [x, text] of table) {
        expect(sent(x).sql).toBe(`SELECT ${text} AS "x" FROM "events"`)
      }
    })

    it("substring", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.substring(e.name, 2, 3) })),
        {
          pg: ['SELECT SUBSTRING("name", 2, 3) AS "x" FROM "events"'],
          mysql: ["SELECT SUBSTRING(`name`, 2, 3) AS `x` FROM `events`"],
          sqlite: ['SELECT SUBSTRING("name", 2, 3) AS "x" FROM "events"'],
          mssql: ["SELECT SUBSTRING([name], 2, 3) AS [x] FROM [events]"],
        },
      )
    })

    it("trim", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.trim(e.name) })), {
        pg: ['SELECT TRIM("name") AS "x" FROM "events"'],
        mysql: ["SELECT TRIM(`name`) AS `x` FROM `events`"],
        sqlite: ['SELECT TRIM("name") AS "x" FROM "events"'],
        mssql: ["SELECT TRIM([name]) AS [x] FROM [events]"],
      })
    })

    it("ltrim", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.ltrim(e.name) })), {
        pg: ['SELECT LTRIM("name") AS "x" FROM "events"'],
        mysql: ["SELECT LTRIM(`name`) AS `x` FROM `events`"],
        sqlite: ['SELECT LTRIM("name") AS "x" FROM "events"'],
        mssql: ["SELECT LTRIM([name]) AS [x] FROM [events]"],
      })
    })

    it("rtrim", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.rtrim(e.name, "x") })),
        {
          pg: ['SELECT RTRIM("name", $1) AS "x" FROM "events"', ["x"]],
          mysql: { throws: "LTRIM / RTRIM with a character set is not supported in mysql" },
          sqlite: ['SELECT RTRIM("name", ?) AS "x" FROM "events"', ["x"]],
          mssql: ["SELECT RTRIM([name], @p0) AS [x] FROM [events]", ["x"]],
        },
      )
    })

    it("length", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.length(e.name) })),
        {
          pg: ['SELECT LENGTH("name") AS "x" FROM "events"'],
          mysql: ["SELECT CHAR_LENGTH(`name`) AS `x` FROM `events`"],
          sqlite: ['SELECT LENGTH("name") AS "x" FROM "events"'],
          mssql: ["SELECT LEN([name]) AS [x] FROM [events]"],
        },
      )
    })

    it("replace", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.replace(e.name, "a", "b") })),
        {
          pg: ['SELECT REPLACE("name", $1, $2) AS "x" FROM "events"', ["a", "b"]],
          mysql: ["SELECT REPLACE(`name`, ?, ?) AS `x` FROM `events`", ["a", "b"]],
          sqlite: ['SELECT REPLACE("name", ?, ?) AS "x" FROM "events"', ["a", "b"]],
          mssql: ["SELECT REPLACE([name], @p0, @p1) AS [x] FROM [events]", ["a", "b"]],
        },
      )
    })

    it("position", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.position("a", e.name) })),
        {
          pg: ['SELECT POSITION($1 IN "name") AS "x" FROM "events"', ["a"]],
          mysql: ["SELECT POSITION(? IN `name`) AS `x` FROM `events`", ["a"]],
          sqlite: ['SELECT INSTR("name", ?) AS "x" FROM "events"', ["a"]],
          mssql: ["SELECT CHARINDEX(@p0, [name]) AS [x] FROM [events]", ["a"]],
        },
      )
    })

    it("overlay", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.overlay(e.name, "***", 2, 3) })),
        {
          pg: ['SELECT OVERLAY("name" PLACING $1 FROM 2 FOR 3) AS "x" FROM "events"', ["***"]],
          mysql: { throws: "OVERLAY is not supported in mysql" },
          sqlite: { throws: "OVERLAY is not supported in sqlite" },
          mssql: { throws: "OVERLAY is not supported in mssql" },
        },
      )
    })

    it("reverse", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.reverse(e.name) })),
        {
          pg: ['SELECT REVERSE("name") AS "x" FROM "events"'],
          mysql: ["SELECT REVERSE(`name`) AS `x` FROM `events`"],
          sqlite: { throws: "REVERSE is not supported in sqlite" },
          mssql: ["SELECT REVERSE([name]) AS [x] FROM [events]"],
        },
      )
    })

    it("regexpReplace", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.regexpReplace(e.name, "[0-9]+", "#") })),
        {
          pg: ['SELECT REGEXP_REPLACE("name", \'[0-9]+\', \'#\') AS "x" FROM "events"'],
          mysql: ["SELECT REGEXP_REPLACE(`name`, '[0-9]+', '#') AS `x` FROM `events`"],
          sqlite: { throws: "REGEXP_REPLACE is not supported in sqlite" },
          mssql: { throws: "REGEXP_REPLACE is not supported in mssql" },
        },
      )
    })

    it("regexpLike", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.regexpLike(e.name, "^a") })),
        {
          pg: ['SELECT REGEXP_LIKE("name", \'^a\') AS "x" FROM "events"'],
          mysql: ["SELECT REGEXP_LIKE(`name`, '^a') AS `x` FROM `events`"],
          sqlite: { throws: "REGEXP_LIKE is not supported in sqlite" },
          mssql: { throws: "REGEXP_LIKE is not supported in mssql" },
        },
      )
    })

    it("regexpMatches", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.regexpMatches(e.name, "[a-z]+", "g") })),
        {
          pg: ['SELECT REGEXP_MATCHES("name", \'[a-z]+\', \'g\') AS "x" FROM "events"'],
          mysql: { throws: "REGEXP_MATCHES is not supported in mysql" },
          sqlite: { throws: "REGEXP_MATCHES is not supported in sqlite" },
          mssql: { throws: "REGEXP_MATCHES is not supported in mssql" },
        },
      )
    })

    it("regexpSubstr", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.regexpSubstr(e.name, "[0-9]+") })),
        {
          pg: ['SELECT REGEXP_SUBSTR("name", \'[0-9]+\') AS "x" FROM "events"'],
          mysql: ["SELECT REGEXP_SUBSTR(`name`, '[0-9]+') AS `x` FROM `events`"],
          sqlite: { throws: "REGEXP_SUBSTR is not supported in sqlite" },
          mssql: { throws: "REGEXP_SUBSTR is not supported in mssql" },
        },
      )
    })
  })

  describe("number", () => {
    it("abs", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.abs(e.score) })), {
        pg: ['SELECT ABS("score") AS "x" FROM "events"'],
        mysql: ["SELECT ABS(`score`) AS `x` FROM `events`"],
        sqlite: ['SELECT ABS("score") AS "x" FROM "events"'],
        mssql: ["SELECT ABS([score]) AS [x] FROM [events]"],
      })
    })

    it("round", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.round(e.score, 2) })),
        {
          pg: ['SELECT ROUND("score"::numeric, 2)::float8 AS "x" FROM "events"'],
          mysql: ["SELECT ROUND(`score`, 2) AS `x` FROM `events`"],
          sqlite: ['SELECT ROUND("score", 2) AS "x" FROM "events"'],
          mssql: ["SELECT ROUND([score], 2) AS [x] FROM [events]"],
        },
      )
    })

    it("ceil", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.ceil(e.score) })), {
        pg: ['SELECT CEIL("score") AS "x" FROM "events"'],
        mysql: ["SELECT CEIL(`score`) AS `x` FROM `events`"],
        sqlite: ['SELECT CEIL("score") AS "x" FROM "events"'],
        mssql: ["SELECT CEILING([score]) AS [x] FROM [events]"],
      })
    })

    it("floor", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.floor(e.score) })),
        {
          pg: ['SELECT FLOOR("score") AS "x" FROM "events"'],
          mysql: ["SELECT FLOOR(`score`) AS `x` FROM `events`"],
          sqlite: ['SELECT FLOOR("score") AS "x" FROM "events"'],
          mssql: ["SELECT FLOOR([score]) AS [x] FROM [events]"],
        },
      )
    })

    it("power", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.power(e.points, 2) })),
        {
          pg: ['SELECT POWER("points", $1) AS "x" FROM "events"', [2]],
          mysql: ["SELECT POWER(`points`, ?) AS `x` FROM `events`", [2]],
          sqlite: ['SELECT POWER("points", ?) AS "x" FROM "events"', [2]],
          mssql: ["SELECT POWER([points], @p0) AS [x] FROM [events]", [2]],
        },
      )
    })

    it("sqrt", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.sqrt(e.points) })),
        {
          pg: ['SELECT SQRT("points") AS "x" FROM "events"'],
          mysql: ["SELECT SQRT(`points`) AS `x` FROM `events`"],
          sqlite: ['SELECT SQRT("points") AS "x" FROM "events"'],
          mssql: ["SELECT SQRT([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("ln", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.ln(e.points) })), {
        pg: ['SELECT LN("points") AS "x" FROM "events"'],
        mysql: ["SELECT LN(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT LN("points") AS "x" FROM "events"'],
        mssql: ["SELECT LOG([points]) AS [x] FROM [events]"],
      })
    })

    it("log", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.log(e.points) })), {
        pg: ['SELECT LOG("points") AS "x" FROM "events"'],
        mysql: ["SELECT LOG10(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT LOG("points") AS "x" FROM "events"'],
        mssql: ["SELECT LOG10([points]) AS [x] FROM [events]"],
      })
    })

    it("exp", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.exp(e.points) })), {
        pg: ['SELECT EXP("points") AS "x" FROM "events"'],
        mysql: ["SELECT EXP(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT EXP("points") AS "x" FROM "events"'],
        mssql: ["SELECT EXP([points]) AS [x] FROM [events]"],
      })
    })

    it("sign", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.sign(e.score) })), {
        pg: ['SELECT SIGN("score") AS "x" FROM "events"'],
        mysql: ["SELECT SIGN(`score`) AS `x` FROM `events`"],
        sqlite: ['SELECT SIGN("score") AS "x" FROM "events"'],
        mssql: ["SELECT SIGN([score]) AS [x] FROM [events]"],
      })
    })

    it("pi", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.pi() })), {
        pg: ['SELECT PI() AS "x" FROM "events"'],
        mysql: ["SELECT PI() AS `x` FROM `events`"],
        sqlite: ['SELECT PI() AS "x" FROM "events"'],
        mssql: ["SELECT PI() AS [x] FROM [events]"],
      })
    })

    it("degrees", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.degrees(e.points) })),
        {
          pg: ['SELECT DEGREES("points") AS "x" FROM "events"'],
          mysql: ["SELECT DEGREES(`points`) AS `x` FROM `events`"],
          sqlite: ['SELECT DEGREES("points") AS "x" FROM "events"'],
          mssql: ["SELECT DEGREES([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("radians", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.radians(e.points) })),
        {
          pg: ['SELECT RADIANS("points") AS "x" FROM "events"'],
          mysql: ["SELECT RADIANS(`points`) AS `x` FROM `events`"],
          sqlite: ['SELECT RADIANS("points") AS "x" FROM "events"'],
          mssql: ["SELECT RADIANS([points]) AS [x] FROM [events]"],
        },
      )
    })

    it("sin", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.sin(e.points) })), {
        pg: ['SELECT SIN("points") AS "x" FROM "events"'],
        mysql: ["SELECT SIN(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT SIN("points") AS "x" FROM "events"'],
        mssql: ["SELECT SIN([points]) AS [x] FROM [events]"],
      })
    })

    it("cos", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.cos(e.points) })), {
        pg: ['SELECT COS("points") AS "x" FROM "events"'],
        mysql: ["SELECT COS(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT COS("points") AS "x" FROM "events"'],
        mssql: ["SELECT COS([points]) AS [x] FROM [events]"],
      })
    })

    it("tan", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.tan(e.points) })), {
        pg: ['SELECT TAN("points") AS "x" FROM "events"'],
        mysql: ["SELECT TAN(`points`) AS `x` FROM `events`"],
        sqlite: ['SELECT TAN("points") AS "x" FROM "events"'],
        mssql: ["SELECT TAN([points]) AS [x] FROM [events]"],
      })
    })
  })

  describe("date", () => {
    it("now", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.now() })), {
        pg: ['SELECT NOW() AS "x" FROM "events"'],
        mysql: ["SELECT NOW() AS `x` FROM `events`"],
      })
    })

    it("currentTimestamp", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.currentTimestamp() })), {
        pg: ['SELECT CURRENT_TIMESTAMP AS "x" FROM "events"'],
        mysql: ["SELECT CURRENT_TIMESTAMP AS `x` FROM `events`"],
        sqlite: ['SELECT CURRENT_TIMESTAMP AS "x" FROM "events"'],
        mssql: ["SELECT CURRENT_TIMESTAMP AS [x] FROM [events]"],
      })
    })

    it("extract", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.extract("year", e.at) })),
        {
          pg: ['SELECT EXTRACT(YEAR FROM "at") AS "x" FROM "events"'],
          mysql: ["SELECT EXTRACT(YEAR FROM `at`) AS `x` FROM `events`"],
          sqlite: ['SELECT CAST(strftime(\'%Y\', "at") AS INTEGER) AS "x" FROM "events"'],
          mssql: ["SELECT DATEPART(year, [at]) AS [x] FROM [events]"],
        },
      )
    })

    it("dateTrunc", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.dateTrunc("day", e.at) })),
        {
          pg: ['SELECT DATE_TRUNC(\'day\', "at") AS "x" FROM "events"'],
          mysql: { throws: "DATE_TRUNC is not supported in mysql" },
          sqlite: { throws: "DATE_TRUNC is not supported in sqlite" },
          mssql: ["SELECT DATETRUNC(day, [at]) AS [x] FROM [events]"],
        },
      )
    })

    it("age", () => {
      expectSql((q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.age(e.at) })), {
        pg: ['SELECT AGE("at") AS "x" FROM "events"'],
        mysql: { throws: "AGE is not supported in mysql" },
        sqlite: { throws: "AGE is not supported in sqlite" },
        mssql: { throws: "AGE is not supported in mssql" },
      })
    })

    it("dateAdd", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.dateAdd(e.at, 3, "day") })),
        {
          pg: ['SELECT ("at" + INTERVAL \'3 days\') AS "x" FROM "events"'],
          mysql: ["SELECT DATE_ADD(`at`, INTERVAL 3 DAY) AS `x` FROM `events`"],
          sqlite: ['SELECT datetime("at", \'+3 days\') AS "x" FROM "events"'],
          mssql: ["SELECT DATEADD(day, 3, [at]) AS [x] FROM [events]"],
        },
      )
    })

    it("dateSub", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.dateSub(e.at, 1, "month") })),
        {
          pg: ['SELECT ("at" - INTERVAL \'1 months\') AS "x" FROM "events"'],
          mysql: ["SELECT DATE_SUB(`at`, INTERVAL 1 MONTH) AS `x` FROM `events`"],
          sqlite: ['SELECT datetime("at", \'-1 months\') AS "x" FROM "events"'],
          mssql: ["SELECT DATEADD(month, -1, [at]) AS [x] FROM [events]"],
        },
      )
    })
  })

  describe("sequence", () => {
    it("nextval", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.nextval("events_id_seq") })), {
        pg: ['SELECT NEXTVAL(\'events_id_seq\') AS "x" FROM "events"'],
        mysql: { throws: "nextval / currval / setval is not supported in mysql" },
        sqlite: { throws: "nextval / currval / setval is not supported in sqlite" },
        mssql: { throws: "nextval / currval / setval is not supported in mssql" },
      })
    })

    it("currval", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.currval("events_id_seq") })), {
        pg: ['SELECT CURRVAL(\'events_id_seq\') AS "x" FROM "events"'],
        mysql: { throws: "nextval / currval / setval is not supported in mysql" },
        sqlite: { throws: "nextval / currval / setval is not supported in sqlite" },
        mssql: { throws: "nextval / currval / setval is not supported in mssql" },
      })
    })

    it("setval", () => {
      expectSql(
        (q) => q.selectFrom("events").select(() => ({ x: f.setval("events_id_seq", 10, true) })),
        {
          pg: ['SELECT SETVAL(\'events_id_seq\', 10, TRUE) AS "x" FROM "events"'],
          mysql: { throws: "nextval / currval / setval is not supported in mysql" },
          sqlite: { throws: "nextval / currval / setval is not supported in sqlite" },
          mssql: { throws: "nextval / currval / setval is not supported in mssql" },
        },
      )
    })
  })

  describe("json", () => {
    it("jsonValue", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.jsonValue(e.doc, "$.name") })),
        {
          pg: ['SELECT JSON_VALUE("doc", \'$.name\') AS "x" FROM "events"'],
          mysql: ["SELECT JSON_VALUE(`doc`, '$.name') AS `x` FROM `events`"],
          sqlite: { throws: "JSON_VALUE function is not supported in sqlite" },
          mssql: ["SELECT JSON_VALUE([doc], N'$.name') AS [x] FROM [events]"],
        },
      )
    })

    it("jsonQuery", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.jsonQuery(e.doc, "$.tags") })),
        {
          pg: ['SELECT JSON_QUERY("doc", \'$.tags\') AS "x" FROM "events"'],
          mysql: { throws: "JSON_QUERY function is not supported in mysql" },
          sqlite: { throws: "JSON_QUERY function is not supported in sqlite" },
          mssql: ["SELECT JSON_QUERY([doc], N'$.tags') AS [x] FROM [events]"],
        },
      )
    })

    it("jsonExists", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.jsonExists(e.doc, "$.name") })),
        {
          pg: ['SELECT JSON_EXISTS("doc", \'$.name\') AS "x" FROM "events"'],
          mysql: ["SELECT JSON_CONTAINS_PATH(`doc`, 'one', '$.name') AS `x` FROM `events`"],
          sqlite: ['SELECT (json_type("doc", \'$.name\') IS NOT NULL) AS "x" FROM "events"'],
          mssql: ["SELECT (JSON_PATH_EXISTS([doc], N'$.name') = 1) AS [x] FROM [events]"],
        },
      )
    })

    it("toJson", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.toJson(e.points) })),
        {
          pg: ['SELECT TO_JSON("points") AS "x" FROM "events"'],
        },
      )
    })

    it("jsonBuildObject", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({
            x: f.jsonBuildObject({ id: e.id, name: e.name, one: 1 }),
          })),
        {
          pg: [
            'SELECT JSON_BUILD_OBJECT(\'id\', "id", \'name\', "name", \'one\', $1::int4) AS "x" FROM "events"',
            [1],
          ],
        },
      )
    })
  })

  describe("array", () => {
    it("array", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.array([e.points, 2]) })),
        {
          pg: ['SELECT ARRAY["points", $1] AS "x" FROM "events"', [2]],
          mysql: { throws: "ARRAY[...] is not supported in mysql" },
          sqlite: { throws: "ARRAY[...] is not supported in sqlite" },
          mssql: { throws: "ARRAY[...] is not supported in mssql" },
        },
      )
    })

    it("arrayContains", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayContains(tags, ["a"]) })), {
        pg: ['SELECT ("tags" @> $1) AS "x" FROM "events"', [["a"]]],
      })
    })

    it("arrayContainedBy", () => {
      expectSql(
        (q) => q.selectFrom("events").select(() => ({ x: f.arrayContainedBy(tags, ["a", "b"]) })),
        {
          pg: ['SELECT ("tags" <@ $1) AS "x" FROM "events"', [["a", "b"]]],
        },
      )
    })

    it("arrayOverlaps", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayOverlaps(tags, ["a"]) })), {
        pg: ['SELECT ("tags" && $1) AS "x" FROM "events"', [["a"]]],
      })
    })

    it("arrayAppend", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayAppend(tags, "z") })), {
        pg: ['SELECT ARRAY_APPEND("tags", $1) AS "x" FROM "events"', ["z"]],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("arrayPrepend", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayPrepend("z", tags) })), {
        pg: ['SELECT ARRAY_PREPEND($1, "tags") AS "x" FROM "events"', ["z"]],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("arrayCat", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayCat(tags, tags) })), {
        pg: ['SELECT ARRAY_CAT("tags", "tags") AS "x" FROM "events"'],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("arrayLength", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayLength(tags) })), {
        pg: ['SELECT ARRAY_LENGTH("tags", 1) AS "x" FROM "events"'],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("arrayPositions", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayPositions(tags, "a") })), {
        pg: ['SELECT ARRAY_POSITIONS("tags", $1) AS "x" FROM "events"', ["a"]],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("arrayPosition", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayPosition(tags, "a") })), {
        pg: ['SELECT ARRAY_POSITION("tags", $1) AS "x" FROM "events"', ["a"]],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("arrayRemove", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayRemove(tags, "a") })), {
        pg: ['SELECT ARRAY_REMOVE("tags", $1) AS "x" FROM "events"', ["a"]],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("arrayReplace", () => {
      expectSql(
        (q) => q.selectFrom("events").select(() => ({ x: f.arrayReplace(tags, "a", "b") })),
        {
          pg: ['SELECT ARRAY_REPLACE("tags", $1, $2) AS "x" FROM "events"', ["a", "b"]],
          mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
          sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
          mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        },
      )
    })

    it("arrayToString", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.arrayToString(tags, ",") })), {
        pg: ['SELECT ARRAY_TO_STRING("tags", $1) AS "x" FROM "events"', [","]],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("unnest", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.unnest(tags) })), {
        pg: ['SELECT UNNEST("tags") AS "x" FROM "events"'],
        mysql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        sqlite: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
        mssql: { throws: "PostgreSQL array functions (array_append / array_cat / unnes" },
      })
    })

    it("anyOf with an array", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: e.points.eq(f.anyOf([1, 2, 3])) })),
        {
          pg: ['SELECT ("points" = ANY ($1)) AS "x" FROM "events"', [[1, 2, 3]]],
          mysql: { throws: "ANY/ALL array operand is not supported in mysql" },
          sqlite: { throws: "ANY/ALL subquery is not supported in sqlite" },
          mssql: { throws: "ANY/ALL array operand is not supported in mssql" },
        },
      )
    })

    it("allOf with an array", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: e.points.gt(f.allOf([1, 2])) })),
        {
          pg: ['SELECT ("points" > ALL ($1)) AS "x" FROM "events"', [[1, 2]]],
          mysql: { throws: "ANY/ALL array operand is not supported in mysql" },
          sqlite: { throws: "ANY/ALL subquery is not supported in sqlite" },
          mssql: { throws: "ANY/ALL array operand is not supported in mssql" },
        },
      )
    })
  })

  describe("other", () => {
    it("stringAgg on SQL Server keeps N for a separator that needs it", () => {
      const sqlOf = (separator: string) =>
        roots.mssql
          .selectFrom("events")
          .select(({ events: e }) => ({ x: f.stringAgg(e.name, separator) }))
          .toSQL().sql
      expect(sqlOf("';'")).toBe("SELECT STRING_AGG([name], ''';''') AS [x] FROM [events]")
      expect(sqlOf("→")).toBe("SELECT STRING_AGG([name], N'→') AS [x] FROM [events]")
    })

    it("tuple", () => {
      expectSql(
        (q) => q.selectFrom("events").select(({ events: e }) => ({ x: f.tuple(e.id, e.name) })),
        {
          pg: ['SELECT ("id", "name") AS "x" FROM "events"'],
          mysql: ["SELECT (`id`, `name`) AS `x` FROM `events`"],
          sqlite: ['SELECT ("id", "name") AS "x" FROM "events"'],
          mssql: { throws: "a tuple outside a comparison" },
        },
      )
    })

    it("textSearch", () => {
      expectSql(
        (q) =>
          q
            .selectFrom("events")
            .select(({ events: e }) => ({ x: f.textSearch([e.name, e.label], "sql") })),
        {
          pg: [
            'SELECT (to_tsvector("name" || \' \' || "label") @@ to_tsquery($1)) AS "x" FROM "events"',
            ["sql"],
          ],
          mysql: ["SELECT MATCH(`name`, `label`) AGAINST(?) AS `x` FROM `events`", ["sql"]],
          sqlite: [
            `SELECT ("events" MATCH ('{"name" "label"} : (' || ('"' || replace(replace(?, '"', '""'), ' ', '" "') || '"') || ')')) AS "x" FROM "events"`,
            ["sql"],
          ],
          mssql: [
            "SELECT CASE WHEN CONTAINS(([name], [label]), @p0) THEN 1 ELSE 0 END AS [x] FROM [events]",
            ["sql"],
          ],
        },
      )
    })

    it("sqlFn", () => {
      expectSql(
        (q) =>
          q.selectFrom("events").select(({ events: e }) => ({ x: f.sqlFn("SOUNDEX", e.name) })),
        {
          pg: ['SELECT SOUNDEX("name") AS "x" FROM "events"'],
          mysql: ["SELECT SOUNDEX(`name`) AS `x` FROM `events`"],
          sqlite: ['SELECT SOUNDEX("name") AS "x" FROM "events"'],
          mssql: ["SELECT SOUNDEX([name]) AS [x] FROM [events]"],
        },
      )
    })

    it("mergeAction", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.mergeAction() })), {
        pg: ['SELECT MERGE_ACTION() AS "x" FROM "events"'],
      })
    })

    it("mergeActionMssql", () => {
      expectSql((q) => q.selectFrom("events").select(() => ({ x: f.mergeActionMssql() })), {
        mssql: ["SELECT $action AS [x] FROM [events]"],
      })
    })
  })
})

describe("aggregate modifiers", () => {
  it("only apply to a function call", () => {
    expect(() => column<number>("n").orderBy(column<number>("m"))).toThrow(
      "applies to a function call",
    )
    expect(() => column<number>("n").withinGroup(column<number>("m"))).toThrow(
      "applies to a function call",
    )
  })
})
