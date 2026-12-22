import { build } from "esbuild"
import { Miniflare } from "miniflare"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { d1Driver } from "../../../src/drivers/d1.ts"
import type { D1Binding } from "../../../src/drivers/d1.ts"
import { CAPABILITIES, casesOn } from "./d1-worker.ts"

let miniflare: Miniflare

beforeAll(async () => {
  const bundle = await build({
    entryPoints: ["test/drivers/conformance/d1-worker.ts"],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  })
  miniflare = new Miniflare({
    workers: [
      {
        config: {
          name: "contract",
          compatibilityDate: "2026-07-01",
          manifest: {
            mainModule: "worker.mjs",
            modules: { "worker.mjs": { type: "esm", contents: bundle.outputFiles[0]!.text } },
          },
          env: { DB: { type: "d1", id: "contract" } },
        },
      },
    ],
  })
  await miniflare.ready
}, 60_000)

afterAll(() => miniflare.dispose())

/** `driverContract()` runs inside workerd, where the binding is; here it only names the cases. */
const cases = casesOn(() => Promise.reject(new Error("the cases run in the worker")))

describe("d1Driver in workerd", () => {
  it("declares what the worker's cases are made for", () => {
    expect(d1Driver({} as D1Binding).capabilities).toEqual(CAPABILITIES)
  })

  const answer = async (query: Record<string, string>): Promise<string> => {
    const asked = new URLSearchParams(query).toString()
    return (await miniflare.dispatchFetch(`http://localhost/?${asked}`)).text()
  }

  it.each(cases.map(({ name }) => name))("%s", async (name) => {
    expect(await answer({ case: name })).toBe("passed")
  })

  it.each(["params.roundtrip", "batch.atomic"])("%s on withSession()", async (name) => {
    expect(await answer({ case: name, session: "" })).toBe("passed")
  })
})
