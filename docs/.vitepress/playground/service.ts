import ts from "typescript-in-browser"

import { MAX_MESSAGE, MAX_PROBLEMS, shorten } from "./limits.ts"
import { DIALECTS } from "./state.ts"
import type { DialectId, PlaygroundState } from "./state.ts"

export type EditorFile = "schema" | "query"

export interface Problem {
  readonly file: EditorFile
  readonly line: number
  readonly from: number
  readonly to: number
  readonly message: string
}

export interface Completion {
  readonly label: string
  readonly kind: string
}

export interface Info {
  readonly from: number
  readonly to: number
  readonly text: string
}

const GLOBALS = `import type { db as instance } from "./db"
declare global {
  const db: typeof instance
}
`

/** The module that types `db`; evaluate.ts builds the same instance. */
function dbModule(id: DialectId): string {
  const { module, factory, options } = DIALECTS[id]
  return `import { sumak } from "sumak"
import { ${factory} } from "${module}"
import { schema } from "./schema"
export const db = sumak({ dialect: ${factory}(${options ? JSON.stringify(options) : ""}), schema })
`
}

const path = (file: EditorFile): string => `/${file}.ts`

/** The TypeScript language service over the two editors; `library` holds the declarations. */
export function createService(library: Readonly<Record<string, string>>) {
  const texts = new Map([...Object.entries(library), ["/globals.d.ts", GLOBALS] as const])
  const versions = new Map<string, number>()

  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    lib: ["lib.esnext.d.ts", "lib.webworker.d.ts"],
    types: [],
  }
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getCurrentDirectory: () => "/",
    getDefaultLibFileName: () => "/lib/lib.esnext.d.ts",
    getScriptFileNames: () => ["/globals.d.ts", path("schema"), path("query")],
    getScriptVersion: (file) => String(versions.get(file) ?? 0),
    getScriptSnapshot: (file) => {
      const text = texts.get(file)
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
    },
    fileExists: (file) => texts.has(file),
    readFile: (file) => texts.get(file),
  })

  const put = (file: string, text: string): void => {
    if (texts.get(file) === text) return
    texts.set(file, text)
    versions.set(file, (versions.get(file) ?? 0) + 1)
  }
  const load = (state: PlaygroundState): void => {
    put(path("schema"), state.schema)
    put(path("query"), state.query)
    put("/db.ts", dbModule(state.dialect))
  }

  const problemsOf = (file: EditorFile): Problem[] =>
    [...service.getSyntacticDiagnostics(path(file)), ...service.getSemanticDiagnostics(path(file))]
      .slice(0, MAX_PROBLEMS)
      .map(({ start = 0, length = 0, file: source, messageText }) => ({
        file,
        line: (source?.getLineAndCharacterOfPosition(start).line ?? 0) + 1,
        from: start,
        to: start + length,
        message: shorten(ts.flattenDiagnosticMessageText(messageText, "\n"), MAX_MESSAGE),
      }))

  const toCommonJs = (text: string): string =>
    ts.transpileModule(text, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        moduleDetection: ts.ModuleDetectionKind.Force,
      },
    }).outputText

  return {
    problems(state: PlaygroundState): Problem[] {
      load(state)
      return [...problemsOf("schema"), ...problemsOf("query")]
    },
    completions(state: PlaygroundState, file: EditorFile, at: number): Completion[] {
      load(state)
      const found = service.getCompletionsAtPosition(path(file), at, undefined)
      return (found?.entries ?? []).map(({ name, kind }) => ({ label: name, kind }))
    },
    info(state: PlaygroundState, file: EditorFile, at: number): Info | undefined {
      load(state)
      const found = service.getQuickInfoAtPosition(path(file), at)
      if (!found) return undefined
      const parts = [found.displayParts, found.documentation].map((part) =>
        ts.displayPartsToString(part),
      )
      const { start, length } = found.textSpan
      const text = shorten(parts.filter(Boolean).join("\n\n"), MAX_MESSAGE)
      return { from: start, to: start + length, text }
    },
    /** The editors as CommonJS, with their types removed and nothing checked. */
    compile(state: PlaygroundState): PlaygroundState {
      return { ...state, schema: toCommonJs(state.schema), query: toCommonJs(state.query) }
    },
  }
}

export type Service = ReturnType<typeof createService>
