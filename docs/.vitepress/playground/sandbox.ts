import type { RunResult } from "./evaluate.ts"
import { MAX_OUTPUT, shorten } from "./limits.ts"
import type { PlaygroundState } from "./state.ts"

const POLICY =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:"

/**
 * The frame has an origin of its own, so it reaches neither the page nor its storage, and its
 * policy blocks every request. The code runs in a worker of the frame, so a loop without an end
 * does not stop the page; the frame passes on the first answer only, and no more of it than the
 * page shows.
 */
export const FRAME = `<!doctype html>
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<script>
const cut = (value) => typeof value === "string" ? value.slice(0, ${MAX_OUTPUT + 1}) : undefined
const answer = ({ ok, sql, params, error }) =>
  parent.postMessage({ ok: ok === true, sql: cut(sql), params: cut(params), error: cut(error) }, "*")
addEventListener("message", ({ source, data }) => {
  if (source !== parent) return
  const worker = new Worker(URL.createObjectURL(new Blob([data.runtime], { type: "text/javascript" })))
  worker.onmessage = (event) => {
    worker.terminate()
    answer(event.data ?? {})
  }
  worker.onerror = (event) => answer({ error: event.message || "The worker failed." })
  worker.postMessage(data.state)
}, { once: true })
</script>`

/** Reads an answer of the sandbox, where the code of a visitor can have written anything. */
export function readResult(data: unknown): RunResult {
  const { ok, sql, params, error } = (data ?? {}) as Record<string, unknown>
  if (ok === true && typeof sql === "string" && typeof params === "string")
    return { ok, sql: shorten(sql, MAX_OUTPUT), params: shorten(params, MAX_OUTPUT) }
  const reason = typeof error === "string" ? error : "The sandbox gave no result."
  return { ok: false, error: shorten(reason, MAX_OUTPUT) }
}

/** Runs compiled code in a frame that is removed when it answers or after `timeoutMs`. */
export function runInSandbox(
  runtime: string,
  state: PlaygroundState,
  timeoutMs = 5000,
): Promise<RunResult> {
  return new Promise((resolve) => {
    const frame = document.createElement("iframe")
    const finish = (result: RunResult): void => {
      clearTimeout(timer)
      removeEventListener("message", listen)
      frame.remove()
      resolve(result)
    }
    const listen = (event: MessageEvent): void => {
      if (event.source === frame.contentWindow) finish(readResult(event.data))
    }
    const timer = setTimeout(
      () => finish({ ok: false, error: `Stopped after ${timeoutMs / 1000} seconds.` }),
      timeoutMs,
    )
    addEventListener("message", listen)
    frame.setAttribute("sandbox", "allow-scripts")
    frame.title = "Playground sandbox"
    frame.hidden = true
    frame.addEventListener(
      "load",
      () => frame.contentWindow?.postMessage({ runtime, state }, "*"),
      { once: true },
    )
    frame.srcdoc = FRAME
    document.body.append(frame)
  })
}
