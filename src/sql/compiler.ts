import { existsSync, readFileSync, statSync } from "node:fs"

import { InvalidQueryError } from "../errors.ts"
import { located } from "./locate.ts"
import { openConfig } from "./open-project.ts"
import type { OpenConfig } from "./open-project.ts"
import { SqlFileProblem } from "./problem.ts"

export interface CompiledModule {
  readonly code: string
  /** The files besides the SQL file that the code depends on. */
  readonly watchedFiles: readonly string[]
}

interface Opened {
  readonly config: OpenConfig
  /** When each watched file was written. */
  readonly state: string
}

/** Turns SQL files into JavaScript modules, and opens the project again when its schema changed. */
export class SqlFileCompiler {
  readonly #tsconfig: string
  #opened: Promise<Opened> | undefined

  constructor(tsconfig: string) {
    this.#tsconfig = tsconfig
  }

  async compile(file: string): Promise<CompiledModule> {
    const { project, watchedFiles } = await this.#project()
    const text = readFileSync(file, "utf8")
    try {
      return { code: await project.javaScript(file, text), watchedFiles }
    } catch (error) {
      if (!(error instanceof SqlFileProblem)) throw error
      throw new InvalidQueryError(located(error, project.pathOf(file), text))
    }
  }

  async close(): Promise<void> {
    const opened = await this.#opened?.catch(() => undefined)
    this.#opened = undefined
    await opened?.config.project.close()
  }

  async #project(): Promise<OpenConfig> {
    const opened = this.#opened
    if (opened !== undefined) {
      const known = await opened.catch(() => undefined)
      if (this.#opened !== opened) return this.#project()
      if (known !== undefined && stateOf(known.config) === known.state) return known.config
      void known?.config.project.close()
    }
    this.#opened = openConfig(this.#tsconfig).then((config) => ({ config, state: stateOf(config) }))
    return (await this.#opened).config
  }
}

function stateOf({ watchedFiles, cacheFile }: OpenConfig): string {
  return watchedFiles
    .filter((file) => file !== cacheFile && existsSync(file))
    .map((file) => statSync(file).mtimeMs)
    .join(" ")
}
