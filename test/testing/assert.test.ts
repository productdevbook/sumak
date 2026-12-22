import { describe, expect, it } from "vitest"

import { check, equal, isA, rejection, same, within } from "../../src/testing/assert.ts"

describe("same()", () => {
  it.each([
    [1n, 1n],
    [new Date(5), new Date(5)],
    [new Uint8Array([1, 2]), new (class extends Uint8Array {})([1, 2])],
    [{ a: [1, { b: null }] }, { a: [1, { b: null }] }],
    [Object.assign(Object.create(null), { a: 1 }), { a: 1 }],
  ])("%o equals %o", (a, b) => {
    expect(same(a, b)).toBe(true)
  })

  it.each([
    [1n, 1],
    [null, undefined],
    [new Date(5), new Date(6)],
    [new Date(5), {}],
    [new Uint8Array([1, 2]), [1, 2]],
    [new Uint8Array([1, 2]), new Uint8Array([1, 2, 3])],
    [{ a: 1 }, { a: 1, b: undefined }],
    [{ a: undefined }, { b: undefined }],
    [[], {}],
  ])("%o differs from %o", (a, b) => {
    expect(same(a, b)).toBe(false)
    expect(same(b, a)).toBe(false)
  })
})

describe("the checks", () => {
  it("say what was expected and what came", () => {
    expect(() => equal(1n, 2, "big")).toThrow('big: expected 2, got "1n"')
    expect(() => check(false, "no")).toThrow("no")
    expect(() => isA(new Error("x"), RangeError, "it")).toThrow(
      "it: expected RangeError, got Error: x",
    )
  })

  it("rejection() gives the error, and fails when there is none", async () => {
    const thrown = new Error("x")
    expect(await rejection(() => Promise.reject(thrown), "it")).toBe(thrown)
    await expect(rejection(async () => 7, "it")).rejects.toThrow("expected a rejection, got 7")
  })

  it("within() gives up on a promise that stays pending", async () => {
    expect(await within(1000, Promise.resolve(1), "it")).toBe(1)
    await expect(within(5, new Promise(() => {}), "it")).rejects.toThrow("no answer after 5 ms")
  })
})
