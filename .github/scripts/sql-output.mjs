import { execFileSync } from "node:child_process"

const labels = JSON.parse(process.env.LABELS ?? "[]")
// The checkout is the merge of the pull request; its first parent is the base branch.
const changed = execFileSync(
  "git",
  ["diff", "--name-only", "HEAD^1", "HEAD", "--", "bench/__snapshots__/"],
  { encoding: "utf8" },
).trim()

if (changed !== "" && !labels.includes("sql-output")) {
  console.error(`${changed}\nThis pull request changes generated SQL: add the label sql-output.`)
  process.exit(1)
}
