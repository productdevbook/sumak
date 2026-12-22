import { resolve } from "node:path"

import { InvalidArgumentError } from "../errors.ts"
import { emitProblem, emitTypes, emitUntyped, emitUntypedSchema } from "./emit-types.ts"
import type { VirtualModule } from "./emit-types.ts"
import { SqlFileProblem } from "./problem.ts"
import { openSqlProject } from "./project.ts"
import type { SqlProject } from "./project.ts"

/** A request of TypeScript's content mapper protocol. */
export interface MapperRequest {
  readonly method: string
  readonly params?: unknown
}

interface OpenParams {
  readonly configFileName: string
  readonly projectHandle: string
  readonly options?: Readonly<Record<string, unknown>> | null
}

interface TransformParams {
  readonly fileName: string
  readonly content: string
  readonly projectHandle: string
}

const OPTION_PROBLEM = 1

/** The answers to TypeScript, one after another: the describing database runs one statement at a time. */
export class SqlMapper {
  readonly #projects = new Map<string, SqlProject | undefined>()
  /** The schema of a project that could not be opened, when it is written in SQL. */
  readonly #schemas = new Map<string, string>()

  async handle({ method, params }: MapperRequest): Promise<unknown> {
    switch (method) {
      case "initialize":
        return { positionEncoding: "utf-16", diagnosticSource: "sumak" }
      case "openProject":
        return this.#open(params as OpenParams)
      case "transform":
        return this.#transform(params as TransformParams)
      case "closeProject":
        return this.#close((params as { projectHandle: string }).projectHandle)
      default:
        throw new InvalidArgumentError(`unknown method ${method}`)
    }
  }

  async #open(params: OpenParams): Promise<unknown> {
    const opened = await openSqlProject(params.configFileName, params.options ?? {})
    await this.#close(params.projectHandle)
    this.#projects.set(params.projectHandle, opened.project)
    if (opened.sqlSchemaFile !== undefined) {
      this.#schemas.set(params.projectHandle, opened.sqlSchemaFile)
    }
    return {
      configIdentity: opened.identity,
      watchedFiles: opened.watchedFiles,
      optionDiagnostics: opened.problems.map(({ option, message }) => ({
        path: [option],
        messageText: message,
        code: OPTION_PROBLEM,
      })),
    }
  }

  async #transform(params: TransformParams): Promise<unknown> {
    const { text, mappings } = await this.#virtual(params)
    return { text, extension: ".ts", mappings }
  }

  async #virtual({ fileName, content, projectHandle }: TransformParams): Promise<VirtualModule> {
    const project = this.#projects.get(projectHandle)
    if (project === undefined) {
      const schema = this.#schemas.get(projectHandle)
      return schema === resolve(fileName) ? emitUntypedSchema() : emitUntyped()
    }
    const code = project.schemaCode(fileName)
    if (code !== undefined) return { text: code, mappings: [] }
    try {
      return emitTypes(await project.describe(content), project.schemaImport(fileName))
    } catch (error) {
      if (error instanceof SqlFileProblem) return emitProblem(error, content)
      const message = error instanceof Error ? error.message : String(error)
      return emitProblem({ message, span: { start: 0, end: 1 } }, content)
    }
  }

  async #close(projectHandle: string): Promise<null> {
    const project = this.#projects.get(projectHandle)
    this.#projects.delete(projectHandle)
    this.#schemas.delete(projectHandle)
    await project?.close()
    return null
  }
}
