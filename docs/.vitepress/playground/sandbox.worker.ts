import * as sumak from "../../../dist/index.mjs"
import * as mssql from "../../../dist/mssql.mjs"
import * as mysql from "../../../dist/mysql.mjs"
import * as pg from "../../../dist/pg.mjs"
import * as sqlite from "../../../dist/sqlite.mjs"
import { evaluate } from "./evaluate.ts"
import type { PlaygroundState } from "./state.ts"

const modules = {
  sumak,
  "sumak/pg": pg,
  "sumak/mysql": mysql,
  "sumak/sqlite": sqlite,
  "sumak/mssql": mssql,
}

addEventListener(
  "message",
  (event: MessageEvent<PlaygroundState>) => postMessage(evaluate(event.data, modules)),
  { once: true },
)
