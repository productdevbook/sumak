import { readFileSync } from "node:fs"
import * as nodeModule from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parentPort, workerData } from "node:worker_threads"

import { InvalidConfigError, InvalidSchemaError } from "../errors.ts"
import { isSchema } from "../schema/define-schema.ts"
import { SQL_FILE_DIALECTS } from "./dialects.ts"
import type { SchemaRequest, SchemaResponse } from "./load-schema.ts"
import { schemaInfo } from "./schema-info.ts"

const { file, dialect, flavor } = workerData as SchemaRequest
const own = new URL("../", import.meta.url).href
const files = new Set<string>([file])
let refused: string | undefined

type Next = (at: string, context: unknown) => unknown

function resolve(specifier: string, context: unknown, next: Next): unknown {
  try {
    return next(specifier, context)
  } catch (error) {
    if (!/^(?:\.|file:).*\.[cm]?js$/.test(specifier)) throw error
    try {
      return next(specifier.replace(/js$/, "ts"), context)
    } catch {
      throw error
    }
  }
}

function load(url: string, context: unknown, next: Next): unknown {
  if (!url.startsWith("file:") || url.includes("/node_modules/") || url.startsWith(own)) {
    return next(url, context)
  }
  const path = fileURLToPath(url)
  files.add(path)
  // Deno reads TypeScript by itself.
  const strips = typeof nodeModule.stripTypeScriptTypes === "function"
  if (!strips || !/\.[cm]?ts$/.test(path)) return next(url, context)
  try {
    return {
      format: path.endsWith(".cts") ? "commonjs" : "module",
      source: nodeModule.stripTypeScriptTypes(readFileSync(path, "utf8")),
      shortCircuit: true,
    }
  } catch (error) {
    refused = path
    throw error
  }
}

async function read(): Promise<SchemaResponse> {
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({ resolve, load } as never)
  } else if (!("Bun" in globalThis)) {
    // Bun reads TypeScript, and finds it behind a .js path, by itself.
    throw new InvalidConfigError("loading a schema for SQL files needs Node 22.15 or later")
  }
  const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>
  const name = isSchema(module.schema) ? "schema" : "default"
  const schema = module[name]
  if (!isSchema(schema)) {
    throw new InvalidSchemaError(
      "the module has no defineSchema() value as its export schema or its default export",
    )
  }
  const info = schemaInfo(schema, SQL_FILE_DIALECTS.get(dialect)!.dialect(flavor))
  return { ok: true, name, info, files: [...files] }
}

read().then(
  (response) => parentPort!.postMessage(response),
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    const response: SchemaResponse = {
      ok: false,
      message: `${refused ?? file}: ${message}`,
      files: [...files],
    }
    parentPort!.postMessage(response)
  },
)
