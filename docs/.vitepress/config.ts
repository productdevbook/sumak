import { defineConfig } from "vitepress"
import llmstxt from "vitepress-plugin-llms"

import { repositoryLinks, setup, slugify } from "./markdown.ts"
import { playground } from "./playground/plugin.ts"
import { sidebar } from "./sidebar.ts"

export default defineConfig({
  title: "sumak",
  description: "Type-safe SQL query builder for TypeScript",
  lang: "en",
  base: "/sumak/",
  markdown: {
    anchor: { slugify },
    attrs: { disable: true },
    config: setup,
  },
  vite: {
    plugins: [
      playground(),
      repositoryLinks(),
      llmstxt({ excludeIndexPage: false, injectLLMHint: false }),
    ],
  },
  transformPageData: ({ relativePath, frontmatter }) =>
    relativePath === "playground.md"
      ? { frontmatter: { ...frontmatter, aside: false } }
      : undefined,
  themeConfig: {
    // No socialLinks: the theme can load their icons from another host.
    nav: [
      { text: "Getting started", link: "/getting-started" },
      { text: "GitHub", link: "https://github.com/productdevbook/sumak" },
    ],
    sidebar,
    outline: [2, 3],
    search: { provider: "local" },
  },
})
