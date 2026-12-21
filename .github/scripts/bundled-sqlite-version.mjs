import { readFileSync } from "node:fs"

const script = readFileSync("node_modules/better-sqlite3/deps/download.sh", "utf8")
const number = Number(/^VERSION="(\d+)"$/m.exec(script)[1])
console.log(
  [Math.floor(number / 1e6), Math.floor(number / 1e4) % 100, Math.floor(number / 100) % 100].join(
    ".",
  ),
)
