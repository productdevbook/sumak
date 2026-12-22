import type { SqlFileSource } from "./source.ts"

/** The JavaScript module a described SQL file runs as. */
export function queryModule(source: SqlFileSource): string {
  return `import { sqlFile } from "sumak/sql"\n\nexport default sqlFile(${JSON.stringify(source, null, 2)})\n`
}
