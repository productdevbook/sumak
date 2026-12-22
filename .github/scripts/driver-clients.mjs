import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

const end = process.argv[2]
if (end !== "oldest" && end !== "newest") {
  console.error("usage: node .github/scripts/driver-clients.mjs <oldest|newest>")
  process.exit(1)
}

const manifest = (path) => JSON.parse(readFileSync(path, "utf8"))
const numbers = (version) => version.split(".").map(Number)
const compare = (a, b) => {
  const [x, y] = [numbers(a), numbers(b)]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

const chosen = Object.entries(manifest("package.json").peerDependencies).map(([name, range]) => {
  const answer = execFileSync("npm", ["view", `${name}@${range}`, "version", "--json"], {
    encoding: "utf8",
  })
  const versions = [JSON.parse(answer)].flat().filter((version) => /^\d+\.\d+\.\d+$/.test(version))
  if (versions.length === 0) throw new Error(`no version of ${name} is in ${range}`)
  versions.sort(compare)
  return { name, range, version: end === "oldest" ? versions[0] : versions.at(-1) }
})

execFileSync("bun", ["add", "--no-save", ...chosen.map((c) => `${c.name}@${c.version}`)], {
  stdio: "inherit",
})

for (const { name, range, version } of chosen) {
  const installed = manifest(`node_modules/${name}/package.json`).version
  if (installed !== version) throw new Error(`${name} is ${installed}, not ${version}`)
  console.log(`${name} ${version} (${range})`)
}
