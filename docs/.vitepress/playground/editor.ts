import { autocompletion } from "@codemirror/autocomplete"
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete"
import { javascript } from "@codemirror/lang-javascript"
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language"
import { setDiagnostics } from "@codemirror/lint"
import { Prec } from "@codemirror/state"
import { EditorView, hoverTooltip, keymap } from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { basicSetup } from "codemirror"

import type { Completion, Info, Problem } from "./service.ts"

export interface EditorOptions {
  readonly parent: HTMLElement
  readonly label: string
  readonly text: string
  completions(at: number): Promise<Completion[]>
  info(at: number): Promise<Info | undefined>
  changed(): void
  run(): void
}

export interface Editor {
  text(): string
  replace(text: string): void
  show(problems: readonly Problem[]): void
  destroy(): void
}

const COMPLETION_TYPES: Readonly<Record<string, string>> = {
  method: "method",
  function: "function",
  "local function": "function",
  const: "constant",
  let: "variable",
  var: "variable",
  "local var": "variable",
  parameter: "variable",
  property: "property",
  getter: "property",
  keyword: "keyword",
  class: "class",
  interface: "interface",
  type: "type",
  string: "text",
}

const colors = HighlightStyle.define([
  { tag: [tags.keyword, tags.operatorKeyword], color: "var(--playground-keyword)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--playground-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--playground-number)" },
  { tag: tags.function(tags.propertyName), color: "var(--playground-call)" },
  { tag: tags.function(tags.variableName), color: "var(--playground-call)" },
  { tag: tags.comment, color: "var(--vp-c-text-2)" },
])

const theme = EditorView.theme({
  "&": { backgroundColor: "var(--vp-c-bg-alt)", color: "var(--vp-c-text-1)", fontSize: "14px" },
  "&.cm-focused": { outline: "2px solid var(--vp-c-brand-1)" },
  ".cm-scroller": { fontFamily: "var(--vp-font-family-mono)", maxHeight: "420px" },
  ".cm-content": { caretColor: "var(--vp-c-text-1)" },
  ".cm-cursor": { borderLeftColor: "var(--vp-c-text-1)" },
  ".cm-gutters": {
    backgroundColor: "var(--vp-c-bg-alt)",
    borderRight: "1px solid var(--vp-c-divider)",
    color: "var(--vp-c-text-2)",
  },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "transparent" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground":
    { backgroundColor: "var(--vp-c-default-3)" },
  ".cm-tooltip": {
    backgroundColor: "var(--vp-c-bg-elv)",
    border: "1px solid var(--vp-c-divider)",
    color: "var(--vp-c-text-1)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--vp-c-default-3)",
    color: "var(--vp-c-text-1)",
  },
  ".playground-info": {
    fontFamily: "var(--vp-font-family-mono)",
    fontSize: "13px",
    maxHeight: "240px",
    maxWidth: "560px",
    overflow: "auto",
    padding: "6px 10px",
    whiteSpace: "pre-wrap",
  },
})

export function createEditor(options: EditorOptions): Editor {
  const complete = async (context: CompletionContext): Promise<CompletionResult | null> => {
    const word = context.matchBefore(/[\w$]*/)
    const from = word?.from ?? context.pos
    const before = context.state.sliceDoc(from - 1, from)
    if (!context.explicit && from === context.pos && !/^[."'`]$/.test(before)) return null
    const found = await options.completions(context.pos)
    return {
      from,
      options: found.map(({ label, kind }) => ({ label, type: COMPLETION_TYPES[kind] ?? "text" })),
      validFor: /^[\w$]*$/,
    }
  }
  const hover = hoverTooltip(async (_, at) => {
    const info = await options.info(at)
    if (!info) return null
    const create = () => {
      const dom = document.createElement("div")
      dom.className = "playground-info"
      dom.textContent = info.text
      return { dom }
    }
    return { pos: info.from, end: info.to, create }
  })
  const view = new EditorView({
    parent: options.parent,
    doc: options.text,
    extensions: [
      Prec.highest(keymap.of([{ key: "Mod-Enter", run: () => (options.run(), true) }])),
      basicSetup,
      javascript({ typescript: true }),
      syntaxHighlighting(colors),
      theme,
      autocompletion({ override: [complete] }),
      hover,
      EditorView.contentAttributes.of({ "aria-label": options.label }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) options.changed()
      }),
    ],
  })
  return {
    text: () => view.state.doc.toString(),
    replace: (text) =>
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }),
    show: (problems) =>
      view.dispatch(
        setDiagnostics(
          view.state,
          problems.map(({ from, to, message }) => ({ from, to, message, severity: "error" })),
        ),
      ),
    destroy: () => view.destroy(),
  }
}
