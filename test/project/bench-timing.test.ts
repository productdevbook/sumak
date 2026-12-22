import { describe, expect, it } from "vitest"

import { LEAST_WINDOWS, MOST_WINDOWS, settled, warm } from "../../bench/src/timing.ts"
import type { Timer } from "../../bench/src/timing.ts"

const never = (name: string, error: unknown) => {
  throw new Error(name, { cause: error })
}

/** A case whose time per call is the next of `times`, and then stays at the last. */
function scripted(times: readonly number[], log: string[] = [], name = "a") {
  const asked: number[] = []
  const timer: Timer = (ms) => {
    asked.push(ms)
    log.push(name)
    return times[Math.min(asked.length, times.length) - 1]!
  }
  return { timer, asked }
}

describe("settled", () => {
  it("is false while one of the last three windows is a new best time", () => {
    expect(settled([100, 80, 60, 50, 40])).toBe(false)
    expect(settled([100, 60, 60, 60, 50])).toBe(false)
  })

  it("is true when none of them is 2 % better than the best before", () => {
    expect(settled([100, 50, 50, 50, 50])).toBe(true)
    expect(settled([100, 50, 49.5, 70, 60])).toBe(true)
  })

  it("needs a window before the last three", () => {
    expect(settled([])).toBe(false)
    expect(settled([50, 50, 50])).toBe(false)
  })
})

describe("warm", () => {
  it("runs a steady case for the asked time and no longer", async () => {
    const { timer, asked } = scripted([50])
    expect(await warm(new Map([["a", timer]]), 250, never)).toEqual([])
    expect(asked).toEqual(Array.from({ length: LEAST_WINDOWS }, () => 250 / LEAST_WINDOWS))
  })

  it("goes on while the time per call falls", async () => {
    const { timer, asked } = scripted([100, 90, 80, 70, 60, 50, 40])
    expect(await warm(new Map([["a", timer]]), 250, never)).toEqual([])
    expect(asked).toHaveLength(10)
  })

  it("stops at the cap and names the case", async () => {
    const falling = scripted(Array.from({ length: 100 }, (_, i) => 1000 * 0.9 ** i))
    const steady = scripted([50])
    const timers = new Map([
      ["falling", falling.timer],
      ["steady", steady.timer],
    ])
    expect(await warm(timers, 250, never)).toEqual(["falling"])
    expect(falling.asked).toHaveLength(MOST_WINDOWS)
    expect(steady.asked).toHaveLength(LEAST_WINDOWS)
  })

  it("runs the cases in turn", async () => {
    const log: string[] = []
    const timers = new Map([
      ["a", scripted([50], log, "a").timer],
      ["b", scripted([50], log, "b").timer],
    ])
    await warm(timers, 250, never)
    expect(log.slice(0, 4)).toEqual(["a", "b", "a", "b"])
  })

  it("reports a case that throws and warms the others", async () => {
    const { timer, asked } = scripted([50])
    const failures: string[] = []
    const timers = new Map<string, Timer>([
      [
        "broken",
        () => {
          throw new Error("no")
        },
      ],
      ["a", timer],
    ])
    const unsettled = await warm(timers, 250, (name, error) => {
      failures.push(`${name}: ${(error as Error).message}`)
    })
    expect(unsettled).toEqual([])
    expect(failures).toEqual(["broken: no"])
    expect(asked).toHaveLength(LEAST_WINDOWS)
  })
})
