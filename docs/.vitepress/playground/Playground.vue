<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef } from "vue"

import type { Editor } from "./editor.ts"
import type { RunResult } from "./evaluate.ts"
import type { Language } from "./language.ts"
import type { EditorFile, Problem } from "./service.ts"
import { decodeState, DEFAULT_STATE, DIALECTS, encodeState } from "./state.ts"
import type { DialectId, PlaygroundState } from "./state.ts"

const HINT = "Press Run to see the SQL."

const dialect = ref<DialectId>(DEFAULT_STATE.dialect)
const ready = ref(false)
const status = ref("Loading the editor and TypeScript.")
const result = shallowRef<RunResult>()
const problems = shallowRef<readonly Problem[]>([])
const schemaElement = useTemplateRef("schemaElement")
const queryElement = useTemplateRef("queryElement")

let editors: Readonly<Record<EditorFile, Editor>> | undefined
let language: Language | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let edits = 0
let runs = 0
let replacing = false
let unmounted = false
// Code that came with the URL must not run before the visitor asks for it.
let allowed = false

const current = (): PlaygroundState => ({
  schema: editors!.schema.text(),
  query: editors!.query.text(),
  dialect: dialect.value,
})

async function check(): Promise<void> {
  const checked = edits
  const found = await language!.problems(current())
  if (checked !== edits || unmounted) return
  problems.value = found
  for (const file of ["schema", "query"] as const)
    editors![file].show(found.filter((problem) => problem.file === file))
}

function clearResult(): void {
  runs++
  result.value = undefined
  status.value = HINT
}

function changed(): void {
  if (replacing) return
  edits++
  clearResult()
  clearTimeout(timer)
  timer = setTimeout(() => {
    history.replaceState(history.state, "", `#${encodeState(current())}`)
    void check().catch(fail)
  }, 300)
}

async function run(): Promise<void> {
  allowed = true
  clearResult()
  status.value = "Running."
  const started = runs
  let answer: RunResult
  try {
    const [compiled, sandbox, runtime] = await Promise.all([
      language!.compile(current()),
      import("./sandbox.ts"),
      import("virtual:sumak-playground/runtime"),
    ])
    if (started !== runs || unmounted) return
    answer = await sandbox.runInSandbox(runtime.default, compiled)
  } catch (error) {
    answer = { ok: false, error: String(error) }
  }
  if (started !== runs) return
  result.value = answer
  status.value = answer.ok ? `SQL for ${DIALECTS[dialect.value].label}.` : "The code failed."
}

function pickDialect(): void {
  changed()
  if (allowed) void run()
}

function openFragment(): void {
  const state = decodeState(location.hash)
  if (!state || !editors) return
  allowed = false
  clearTimeout(timer)
  replacing = true
  editors.schema.replace(state.schema)
  editors.query.replace(state.query)
  replacing = false
  dialect.value = state.dialect
  edits++
  clearResult()
  void check().catch(fail)
}

function fail(error: unknown): void {
  status.value = `The playground failed: ${String(error)}`
}

onMounted(async () => {
  try {
    const [{ createEditor }, { startLanguage }] = await Promise.all([
      import("./editor.ts"),
      import("./language.ts"),
    ])
    const started = await startLanguage()
    if (unmounted) return started.stop()
    language = started
    const state = decodeState(location.hash) ?? DEFAULT_STATE
    dialect.value = state.dialect
    const open = (file: EditorFile, parent: HTMLElement): Editor =>
      createEditor({
        parent,
        label: `${file}.ts`,
        text: state[file],
        completions: (at) => started.completions(current(), file, at),
        info: (at) => started.info(current(), file, at),
        changed,
        run: () => void run(),
      })
    editors = {
      schema: open("schema", schemaElement.value!),
      query: open("query", queryElement.value!),
    }
    addEventListener("hashchange", openFragment)
    ready.value = true
    status.value = HINT
    await check()
  } catch (error) {
    fail(error)
  }
})

onBeforeUnmount(() => {
  unmounted = true
  runs++
  clearTimeout(timer)
  removeEventListener("hashchange", openFragment)
  language?.stop()
  editors?.schema.destroy()
  editors?.query.destroy()
})
</script>

<template>
  <section class="playground" aria-label="Playground">
    <p class="file">schema.ts</p>
    <div ref="schemaElement" class="editor" data-testid="schema"></div>
    <p class="file">query.ts</p>
    <div ref="queryElement" class="editor" data-testid="query"></div>
    <ul v-if="problems.length > 0" class="problems" data-testid="problems">
      <li v-for="(problem, index) in problems" :key="index">
        {{ problem.file }}.ts:{{ problem.line }}: {{ problem.message }}
      </li>
    </ul>
    <div class="bar">
      <label>
        Dialect
        <select v-model="dialect" :disabled="!ready" @change="pickDialect">
          <option v-for="(choice, id) in DIALECTS" :key="id" :value="id">{{ choice.label }}</option>
        </select>
      </label>
      <button type="button" :disabled="!ready" @click="run">Run</button>
      <span role="status" data-testid="status">{{ status }}</span>
    </div>
    <template v-if="result?.ok">
      <p class="file">sql</p>
      <pre class="output" tabindex="0" data-testid="sql">{{ result.sql }}</pre>
      <p class="file">params</p>
      <pre class="output" tabindex="0" data-testid="params">{{ result.params }}</pre>
    </template>
    <pre v-else-if="result" class="output error" tabindex="0" data-testid="error">{{
      result.error
    }}</pre>
  </section>
</template>

<style scoped>
.playground {
  --playground-keyword: #a21caf;
  --playground-string: #166534;
  --playground-number: #9a3412;
  --playground-call: #1d4ed8;
  margin-top: 24px;
}

:global(.dark .playground) {
  --playground-keyword: #e879f9;
  --playground-string: #86efac;
  --playground-number: #fdba74;
  --playground-call: #93c5fd;
}

.playground .file {
  margin: 16px 0 6px;
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 20px;
}

.editor {
  min-height: 60px;
  border: 1px solid var(--vp-c-divider);
}

.playground .problems {
  margin: 12px 0 0;
  padding: 0;
  color: var(--vp-c-danger-1);
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 20px;
  list-style: none;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 16px;
}

.bar select {
  margin-left: 6px;
  padding: 6px 10px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background: var(--vp-c-bg);
}

.bar button {
  padding: 6px 18px;
  border-radius: 6px;
  background: #be123c;
  color: #fff;
  font-weight: 600;
}

.bar button:hover:not(:disabled) {
  background: #9f1239;
}

.bar button:disabled,
.bar select:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.bar button:focus-visible,
.bar select:focus-visible,
.output:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 2px;
}

.output {
  margin: 0;
  padding: 12px 16px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  font-size: 14px;
  line-height: 22px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.output.error {
  margin-top: 16px;
  color: var(--vp-c-danger-1);
}
</style>
