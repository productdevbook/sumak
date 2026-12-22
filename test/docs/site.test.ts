import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix } from "node:path"

import { afterAll, describe, expect, it } from "vitest"

import {
  isComment,
  repositoryLinks,
  setup,
  siteLink,
  slugify,
} from "../../docs/.vitepress/markdown.ts"
import { sidebar } from "../../docs/.vitepress/sidebar.ts"
import { foreignLoads, siteProblems } from "../../scripts/docs-site.ts"
import { documentation } from "./pages.ts"

const pages = documentation()
const readme = pages.get("README.md")!
const links = sidebar.flatMap((group) => group.items).map((item) => item.link)

/** A page without its fences and hidden comments. */
function prose(text: string): string {
  return text.replaceAll(/^```.*\n[\s\S]*?^```$/gm, "").replaceAll(/<!--[\s\S]*?-->/g, "")
}
const withoutCode = (text: string): string => prose(text).replaceAll(/`[^`\n]*`/g, "")

function anchors(text: string): Set<string> {
  const ids = new Set([...prose(text).matchAll(/<a id="([^"]+)">/g)].map((m) => m[1]!))
  const seen = new Map<string, number>()
  for (const [, heading] of prose(text).matchAll(/^#{1,6} (.+)$/gm)) {
    const slug = slugify(heading!.replaceAll(/\[([^\]]*)\]\([^)]*\)/g, "$1"))
    const count = seen.get(slug) ?? 0
    seen.set(slug, count + 1)
    ids.add(count === 0 ? slug : `${slug}-${count}`)
  }
  return ids
}

/** The links between files of the repository that lead nowhere. */
function deadLinks(from: string, text: string): string[] {
  return [...withoutCode(text).matchAll(/\]\(([^)\s]+)\)/g)]
    .map((m) => m[1]!)
    .filter((href) => !/^(?:https?|mailto):/.test(href))
    .filter((href) => {
      const [path, anchor] = href.split("#") as [string, string?]
      const target = path === "" ? from : posix.join(posix.dirname(from), path)
      if (!existsSync(target)) return true
      const page = pages.get(target)
      return anchor !== undefined && page !== undefined && !anchors(page).has(anchor)
    })
    .map((href) => `${from}: ${href}`)
}

describe("README", () => {
  it("is under 250 lines", () => {
    expect(readme.split("\n").length).toBeLessThan(250)
  })

  it("keeps every anchor it had, next to a link to the section that moved", () => {
    const old = JSON.parse(readFileSync("test/docs/readme-anchors.json", "utf8")) as string[]
    const now = anchors(readme)
    expect(old.length).toBeGreaterThan(150)
    expect(old.filter((anchor) => !now.has(anchor))).toEqual([])
    const moved = [...readme.matchAll(/<a id="([^"]+)"><\/a>(\[)?/g)].filter((m) => !m[2])
    expect(moved.map((m) => m[1])).toEqual(["table-of-contents"])
  })

  it("links to every page of the site", () => {
    const missing = links.filter(
      (link) => !readme.includes(`](./docs${link === "/" ? "/index" : link}.md)`),
    )
    expect(missing).toEqual([])
  })
})

describe("the pages", () => {
  it("are all in the sidebar, once", () => {
    const files = [...pages.keys()].filter((path) => path.startsWith("docs/"))
    expect(links.map((link) => `docs${link === "/" ? "/index" : link}.md`).toSorted()).toEqual(
      files.toSorted(),
    )
  })

  it("have the recipes", () => {
    for (const recipe of ["getting-started", "data-types", "relations", "dynamic-filters"])
      expect(links).toContain(`/${recipe}`)
    expect(links).toContain("/compiled-queries")
    expect(links).toContain("/testing")
  })

  it("have the comparisons and the rules for assistants", () => {
    for (const page of ["coming-from-drizzle", "coming-from-kysely", "what-sumak-does-not-do"])
      expect(links).toContain(`/${page}`)
    expect(links).toContain("/rules-for-assistants")
  })

  it.each([...pages])("%s has no dead link", (path, text) => {
    expect(deadLinks(path, text)).toEqual([])
  })

  it.each([...pages].filter(([path]) => path.startsWith("docs/")))(
    "%s starts with its title and has nothing Vue would read as a template",
    (_, text) => {
      expect(text).toMatch(/^# \S/)
      expect(prose(text)).not.toContain("{{")
      expect(withoutCode(text).match(/<(?!br>)\/?[a-z][^>\n]*>?/gi) ?? []).toEqual([])
    },
  )
})

describe("the site's Markdown", () => {
  it("gives a heading the id GitHub gives it", () => {
    expect(slugify("`$if()` — conditional clause")).toBe("if--conditional-clause")
    expect(slugify("Several databases: `--env`")).toBe("several-databases---env")
    expect(slugify("What's recovered")).toBe("whats-recovered")
    expect(slugify("snake_case Über 2")).toBe("snake_case-über-2")
  })

  it("sends a link out of docs/ to the repository and leaves the others", () => {
    expect(siteLink("../MIGRATION.md#08-to-09")).toBe(
      "https://github.com/productdevbook/sumak/blob/main/MIGRATION.md#08-to-09",
    )
    expect(siteLink("./select.md")).toBe("./select.md")
    expect(siteLink("https://bun.sh")).toBe("https://bun.sh")
  })

  it("does the same in the Markdown llms.txt is made from", () => {
    const { enforce, transform } = repositoryLinks()
    expect(enforce).toBe("pre")
    expect(transform("[a](../test/a.test.ts), [b](./b.md)", "/docs/select.md")).toBe(
      "[a](https://github.com/productdevbook/sumak/blob/main/test/a.test.ts), [b](./b.md)",
    )
    expect(transform("[a](../b)", "/docs/theme/index.ts")).toBeUndefined()
  })

  it("knows a block that is only a comment", () => {
    expect(isComment("<!-- docs:setup\nconst a = 1\n-->\n")).toBe(true)
    expect(isComment("<!-- a --><b>x</b>")).toBe(false)
    expect(isComment("<!-- a -->\n<b>x</b>\n<!-- b -->")).toBe(false)
  })

  it("drops hidden set-up and rewrites the links of a page", () => {
    const rules: ((state: { tokens: any[] }) => void)[] = []
    const disabled: string[] = []
    setup({
      core: {
        ruler: {
          disable: (name) => disabled.push(name),
          push: (_, rule) => void rules.push(rule),
        },
      },
    })
    const attributes = new Map([["href", "../examples"]])
    const link = {
      type: "link_open",
      attrGet: (name: string) => attributes.get(name) ?? null,
      attrSet: (name: string, value: string) => void attributes.set(name, value),
    }
    const comment = { type: "html_block", content: "<!-- docs:use a -->\n", children: null }
    const inline = { type: "inline", content: "", children: [link] }
    const playground = { type: "html_block", content: "<!-- playground -->\n", children: null }
    const state = { tokens: [comment, inline, playground] }
    for (const rule of rules) rule(state)
    expect(disabled).toEqual(["emoji"])
    expect(state.tokens).toEqual([
      inline,
      { type: "html_block", content: "<Playground />\n", children: null },
    ])
    expect(attributes.get("href")).toBe(
      "https://github.com/productdevbook/sumak/blob/main/examples",
    )
  })
})

describe("the site", () => {
  const dir = mkdtempSync(join(tmpdir(), "sumak-site-"))
  afterAll(() => rmSync(dir, { recursive: true }))
  const put = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }

  it("finds what a page loads from another host, and no link", () => {
    const html = [
      '<a href="https://github.com/x">x</a>',
      '<link rel="stylesheet" href="/sumak/style.css">',
      '<script src="/sumak/app.js"></script>',
      '<link rel="preconnect" href="https://fonts.example">',
      '<script async src="https://stats.example/s.js"></script>',
      '<img alt="x" src="//img.example/a.png">',
      "<code>&lt;img src=&quot;https://shown.example&quot;&gt;</code>",
    ].join("\n")
    expect(foreignLoads("html", html).toSorted()).toEqual([
      "//img.example/a.png",
      "https://fonts.example",
      "https://stats.example/s.js",
    ])
    const css = '@import "https://a.example/x.css";a{background:url(https://b.example/y.png)}'
    expect(foreignLoads("css", css).toSorted()).toEqual([
      "https://a.example/x.css",
      "https://b.example/y.png",
    ])
    expect(foreignLoads("css", "a{background:url(/sumak/y.png)}")).toEqual([])
    expect(foreignLoads("js", 'fetch("https://c.example");open("https://d.example")')).toEqual([
      "https://c.example",
    ])
  })

  it("must have every page of the sidebar", () => {
    const names = links.map((link) => (link === "/" ? "/index" : link))
    for (const name of names) {
      put(`${name}.html`, "<p>x</p>")
      put(`${name}.md`, "x")
    }
    const index = names.map((name) => `- [x](/sumak${name}.md)`)
    const full = names.map((name) => `---\nurl: /sumak${name}.md\n---\n\nx`)
    put("llms.txt", index.join("\n"))
    put("llms-full.txt", full.join("\n"))
    expect(siteProblems(dir)).toEqual([])

    put("llms.txt", index.filter((line) => !line.includes("/rules-for-assistants")).join("\n"))
    put("llms-full.txt", `${full.slice(1).join("\n")}\n[x](../README.md)`)
    expect(siteProblems(dir)).toEqual([
      "llms.txt does not have /rules-for-assistants.md",
      "llms-full.txt does not have /index.md",
      "llms-full.txt links to ../README.md, which is not on the site",
    ])
    rmSync(join(dir, "llms-full.txt"))
    put("llms.txt", index.join("\n"))
    expect(siteProblems(dir)).toEqual(["llms-full.txt was not built"])
    put("llms-full.txt", full.join("\n"))

    rmSync(join(dir, "select.html"))
    put("assets/style.css", "a{background:url(https://b.example/y.png)}")
    expect(siteProblems(dir)).toEqual([
      "/select.html is in the sidebar and was not built",
      `${join("assets", "style.css")} loads https://b.example/y.png`,
    ])
  })

  it("is configured without a tracker, a web font or an icon host", () => {
    const config = readFileSync("docs/.vitepress/config.ts", "utf8")
    expect(config).not.toMatch(/^\s*(?:head|socialLinks|transformHead)\b/m)
    expect(config).toContain('provider: "local"')
    expect(config).toContain("excludeIndexPage: false")
    const theme = readFileSync("docs/.vitepress/theme/index.ts", "utf8")
    expect(theme).toContain('from "vitepress/theme-without-fonts"')
  })

  it("keeps its dependencies out of the package", () => {
    const read = (path: string) =>
      JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, string> | undefined>
    const own = Object.keys(read("docs/package.json").devDependencies!)
    expect(own).toEqual([
      "@codemirror/autocomplete",
      "@codemirror/lang-javascript",
      "@codemirror/language",
      "@codemirror/lint",
      "@codemirror/state",
      "@codemirror/view",
      "@lezer/highlight",
      "@playwright/test",
      "codemirror",
      "typescript-in-browser",
      "vite",
      "vitepress",
      "vitepress-plugin-llms",
    ])
    const { dependencies, devDependencies, peerDependencies } = read("package.json")
    const all = { ...dependencies, ...devDependencies, ...peerDependencies }
    expect(own.filter((name) => name in all)).toEqual([])
    expect(existsSync("docs/bun.lock")).toBe(true)
  })
})
