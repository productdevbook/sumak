import { InvalidConfigError } from "../errors.ts"
import { openSqlProject } from "./project.ts"
import type { Env, SqlProject } from "./project.ts"
import { readSqlTsconfig } from "./tsconfig.ts"
import type { SqlTsconfig } from "./tsconfig.ts"

export interface OpenConfig {
  readonly config: SqlTsconfig
  readonly project: SqlProject
  /** The files whose change makes another project of it. */
  readonly watchedFiles: readonly string[]
  /** One of them that describing itself writes. */
  readonly cacheFile: string | undefined
}

/** Opens the project a tsconfig describes, as TypeScript's content mapper does. */
export async function openConfig(tsconfig: string, env?: Env): Promise<OpenConfig> {
  const config = readSqlTsconfig(tsconfig)
  const { project, problems, watchedFiles, cacheFile } = await openSqlProject(
    config.file,
    config.options,
    env,
  )
  if (project === undefined) {
    const [first] = problems
    throw new InvalidConfigError(
      `${config.file}: ${problems.map(({ option, message }) => `${option}: ${message}`).join("; ")}`,
      first?.option,
    )
  }
  return { config, project, watchedFiles: [config.file, ...watchedFiles], cacheFile }
}
