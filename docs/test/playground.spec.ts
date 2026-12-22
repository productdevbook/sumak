import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"

import { expect, test } from "@playwright/test"
import type { Locator, Page, Response } from "@playwright/test"

import { MAX_OUTPUT } from "../.vitepress/playground/limits.ts"
import {
  decodeState,
  DEFAULT_STATE,
  DIALECTS,
  encodeState,
} from "../.vitepress/playground/state.ts"
import type { DialectId, PlaygroundState } from "../.vitepress/playground/state.ts"

const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8")
const [, shown] = /^## See the SQL$[\s\S]*?^```ts\n([\s\S]*?)^```$/m.exec(readme)!
const select = shown!.replaceAll(/^\/\/.*\n/gm, "")
const expected = [...shown!.matchAll(/^\/\/ ([\w ]+): (.*)\n\/\/ params: (.*)$/gm)].map((m) => ({
  label: m[1]!,
  sql: m[2]!,
  params: m[3]!,
}))
const idOf = (label: string): DialectId =>
  (Object.keys(DIALECTS) as DialectId[]).find((id) => DIALECTS[id].label === label)!

const fragment = (state: Partial<PlaygroundState>): string =>
  `#${encodeState({ ...DEFAULT_STATE, ...state })}`

async function open(page: Page, hash = ""): Promise<void> {
  await page.goto(`./playground.html${hash}`)
  await expect(runButton(page)).toBeEnabled()
}

const runButton = (page: Page) => page.getByRole("button", { name: "Run", exact: true })
const dialect = (page: Page) => page.getByLabel("Dialect")
const editor = (page: Page, file: "schema" | "query") =>
  page.getByRole("textbox", { name: `${file}.ts` })

async function write(page: Page, file: "schema" | "query", text: string): Promise<void> {
  await editor(page, file).click()
  await page.keyboard.press("ControlOrMeta+a")
  await page.keyboard.insertText(text)
}

test("the select of the README prints the SQL and params of its comments", async ({ page }) => {
  const foreign: string[] = []
  page.on("request", (request) => {
    const { protocol, host } = new URL(request.url())
    if (protocol.startsWith("http") && host !== "localhost:4173") foreign.push(request.url())
  })
  expect(expected).toHaveLength(4)
  for (const { label, sql, params } of expected) {
    await page.goto("about:blank")
    await open(page, fragment({ query: select, dialect: idOf(label) }))
    await expect(dialect(page)).toHaveValue(idOf(label))
    await runButton(page).click()
    await expect(page.getByTestId("sql")).toHaveText(sql)
    await expect(page.getByTestId("params")).toHaveText(params)
  }
  expect(foreign).toEqual([])
})

test("the URL keeps the schema, the query and the dialect", async ({ page }) => {
  await open(page)
  const state: PlaygroundState = {
    schema: DEFAULT_STATE.schema.replace("users:", "people:"),
    query: 'db.selectFrom("people").select("name").toSQL()',
    dialect: "sqlite",
  }
  await write(page, "schema", state.schema)
  await write(page, "query", state.query)
  await dialect(page).selectOption(state.dialect)
  await expect.poll(() => decodeState(new URL(page.url()).hash)).toEqual(state)

  await page.reload()
  await expect(runButton(page)).toBeEnabled()
  await expect(editor(page, "schema")).toContainText("people:")
  await expect(editor(page, "query")).toHaveText(state.query)
  await expect(dialect(page)).toHaveValue("sqlite")
  await runButton(page).click()
  await expect(page.getByTestId("sql")).toHaveText('SELECT "name" FROM "people"')
})

test("code of a URL runs only after Run is pressed", async ({ page }) => {
  let frames = 0
  page.on("frameattached", () => frames++)
  await open(page, fragment({ query: 'db.selectFrom("users").select("nickname")' }))
  await expect(page.getByTestId("problems")).toContainText("nickname")
  await dialect(page).selectOption("mysql")
  await expect(page.getByTestId("status")).toHaveText("Press Run to see the SQL.")
  await expect.poll(() => decodeState(new URL(page.url()).hash)?.dialect).toBe("mysql")
  expect(frames).toBe(0)

  const good = fragment({})
  await page.evaluate((hash) => void (location.hash = hash), good)
  await expect(page.getByTestId("problems")).toHaveCount(0)
  expect(frames).toBe(0)
  await runButton(page).click()
  await expect(page.getByTestId("sql")).toContainText("$1")
  expect(frames).toBe(1)
  await expect(page.locator("iframe")).toHaveCount(0)

  await dialect(page).selectOption("mssql")
  await expect(page.getByTestId("sql")).toContainText("@p0")
  expect(frames).toBe(2)

  const other = fragment({ query: 'db.selectFrom("users").select("nickname")', dialect: "mysql" })
  await page.evaluate((hash) => void (location.hash = hash), other)
  await expect(page.getByTestId("problems")).toContainText("nickname")
  await expect(page.getByTestId("sql")).toHaveCount(0)
  await dialect(page).selectOption("sqlite")
  await expect.poll(() => decodeState(new URL(page.url()).hash)?.dialect).toBe("sqlite")
  expect(frames).toBe(2)
})

test("the code reaches neither the page, nor storage, nor the network", async ({ page }) => {
  let requests = 0
  const server = createServer((_, response) => {
    requests++
    response.setHeader("access-control-allow-origin", "*")
    response.setHeader("content-type", "text/javascript")
    response.end("0")
  })
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve))
  const url = `http://localhost:${(server.address() as AddressInfo).port}/`
  try {
    await page.goto("./playground.html")
    const reached = await page.evaluate(async (target) => (await fetch(target)).text(), url)
    expect([reached, requests]).toEqual(["0", 1])

    const attempt = (code: string): string =>
      `(() => { try { ${code}; return "done" } catch { return "blocked" } })()`
    const query = `
const request = new XMLHttpRequest()
const seen = [
  typeof document,
  typeof localStorage,
  self.origin,
  ${attempt(`request.open("GET", "${url}", false); request.send()`)},
  ${attempt(`importScripts("${url}")`)},
]
;({ sql: seen.join(" "), params: [] })`
    await page.goto("about:blank")
    await open(page, fragment({ query }))
    await runButton(page).click()
    await expect(page.getByTestId("sql")).toHaveText("undefined undefined null blocked blocked")
    expect(requests).toBe(1)
  } finally {
    server.close()
  }
})

test("a loop without an end is stopped", async ({ page }) => {
  await open(page, fragment({ query: "while (true) {}" }))
  await runButton(page).click()
  await expect(page.getByTestId("status")).toHaveText("Running.")
  await expect(page.getByTestId("error")).toHaveText("Stopped after 5 seconds.")
  await expect(page.locator("iframe")).toHaveCount(0)
})

test("a URL cannot fill the page with problems or output", async ({ page }) => {
  await open(page, fragment({ query: "nope;\n".repeat(5000) }))
  await expect(page.getByTestId("problems").getByRole("listitem")).toHaveCount(50)

  await page.goto("about:blank")
  const flood =
    'for (let i = 0; i < 20; i++) postMessage({ ok: true, sql: "x".repeat(5_000_000), params: "[]" })'
  await open(page, fragment({ query: flood }))
  await runButton(page).click()
  await expect(page.getByTestId("params")).toHaveText("[]")
  expect((await page.getByTestId("sql").textContent())!.length).toBe(MAX_OUTPUT + 1)
  await expect(page.locator("iframe")).toHaveCount(0)
})

test("the editors know the types of sumak, the schema and the dialect", async ({ page }) => {
  const insert = 'db.insertInto("users").values({ name: "Ada" }).returning("id").toSQL()'
  await open(page, fragment({ query: insert, dialect: "mysql" }))
  const problems = page.getByTestId("problems")
  await expect(problems).toContainText("query.ts:1:")
  await dialect(page).selectOption("pg")
  await expect(problems).toHaveCount(0)

  await write(page, "query", 'db.selectFrom("users").select("')
  await page.keyboard.press("Control+Space")
  const list = page.getByRole("listbox")
  for (const column of ["age", "id", "name"])
    await expect(list.getByRole("option", { name: column, exact: true })).toBeVisible()
})

test("the other pages do not load the editor", async ({ page }) => {
  const largest = async (path: string, ready: Locator): Promise<number> => {
    const sizes: Promise<number>[] = []
    const collect = (response: Response): void => {
      if (new URL(response.url()).pathname.endsWith(".js"))
        sizes.push(response.body().then((body) => body.length))
    }
    page.on("response", collect)
    await page.goto(path)
    await expect(ready).toBeVisible()
    await page.waitForLoadState("networkidle")
    page.off("response", collect)
    return Math.max(...(await Promise.all(sizes)))
  }
  expect(
    await largest("./getting-started.html", page.getByRole("heading", { level: 1 })),
  ).toBeLessThan(400_000)
  expect(
    await largest("./playground.html", page.getByText("Press Run to see the SQL.")),
  ).toBeGreaterThan(1_000_000)
})
