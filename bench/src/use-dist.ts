import { registerHooks } from "node:module"
import { pathToFileURL } from "node:url"

/**
 * Preloaded into every measured process: the scenarios import sumak from `src/`, and this loads the
 * built files of `BENCH_SUMAK` instead. The base and the head run the same scenarios this way, and
 * sumak runs as published JavaScript, as kysely and drizzle do.
 */
const sources = new URL("../../src/", import.meta.url).href
const built = pathToFileURL(`${process.env.BENCH_SUMAK}/dist/`).href

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith(".") && context.parentURL !== undefined) {
      const { href } = new URL(specifier, context.parentURL)
      if (href.startsWith(sources)) {
        const url = built + href.slice(sources.length).replace(/\.ts$/, ".mjs")
        return { url, shortCircuit: true }
      }
    }
    return next(specifier, context)
  },
})
