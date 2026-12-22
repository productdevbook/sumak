# Temporal Tables (SQL:2011)

<!-- docs:use getting-started#instances -->

The examples use the schema and `db` of [Getting started](./getting-started.md#quick-start).

SQL Server only (`FOR SYSTEM_TIME`). The clause takes expression nodes; `.node` of `val(...)` is a bound parameter.

```ts
import { val } from "sumak"

// Point-in-time query
mssqlDb
  .selectFrom("users")
  .select("id")
  .forSystemTime({ kind: "as_of", timestamp: val("2024-01-01").node })
  .toSQL()
// SELECT [id] FROM [users] FOR SYSTEM_TIME AS OF @p0
// params: ["2024-01-01"]

// Time range
mssqlDb
  .selectFrom("users")
  .select("id")
  .forSystemTime({ kind: "between", start: val("2024-01-01").node, end: val("2024-12-31").node })
  .toSQL()
// SELECT [id] FROM [users] FOR SYSTEM_TIME BETWEEN @p0 AND @p1
// params: ["2024-01-01","2024-12-31"]

// Full history
mssqlDb.selectFrom("users").select("id").forSystemTime({ kind: "all" }).toSQL()
// SELECT [id] FROM [users] FOR SYSTEM_TIME ALL
```

Modes: `as_of`, `from_to`, `between`, `contained_in`, `all`.
