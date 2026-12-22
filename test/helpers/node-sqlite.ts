import { createRequire } from "node:module"

const require = createRequire(import.meta.url)

/** `node:sqlite` as Node has it; Vite takes its import for a package named `sqlite`. */
export const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite")
