import { bunSqlFiles } from "sumak/sql/plugin"

const { success, logs } = await Bun.build({
  entrypoints: ["./main.mjs"],
  outdir: "bundle",
  target: "bun",
  plugins: [bunSqlFiles()],
})
if (!success) throw new AggregateError(logs, "Bun.build failed")
