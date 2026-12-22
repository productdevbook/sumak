const REPOSITORY = "https://github.com/productdevbook/sumak/blob/main/"

interface Token {
  type: string
  content: string
  children: Token[] | null
  attrGet(name: string): string | null
  attrSet(name: string, value: string): void
}

interface Markdown {
  core: {
    ruler: {
      disable(name: string): unknown
      push(name: string, rule: (state: { tokens: Token[] }) => void): void
    }
  }
}

/** The id GitHub gives a heading, so one link works there and on the site. */
export function slugify(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replaceAll(" ", "-")
}

/** A link out of docs/ is relative in the repository and goes to GitHub on the site. */
export function siteLink(href: string): string {
  return href.startsWith("../") ? REPOSITORY + href.slice("../".length) : href
}

/** Runs before llms.txt is made, so its copies of the pages have no link to a file the site lacks. */
export function repositoryLinks(): {
  name: string
  enforce: "pre"
  transform(code: string, id: string): string | undefined
} {
  return {
    name: "sumak:repository-links",
    enforce: "pre",
    transform: (code, id) =>
      id.endsWith(".md")
        ? code.replaceAll(/\]\((\.\.\/[^)\s]+)\)/g, (_, href: string) => `](${siteLink(href)})`)
        : undefined,
  }
}

/** Whether a block is only a comment, such as the hidden set-up of a snippet. */
export function isComment(html: string): boolean {
  return /^<!--(?:(?!-->)[\s\S])*-->\s*$/.test(html)
}

const PLAYGROUND = /^<!-- playground -->\s*$/

export function setup(md: Markdown): void {
  md.core.ruler.disable("emoji")
  md.core.ruler.push("sumak", (state) => {
    for (const token of state.tokens)
      if (token.type === "html_block" && PLAYGROUND.test(token.content))
        token.content = "<Playground />\n"
    state.tokens = state.tokens.filter(
      (token) => token.type !== "html_block" || !isComment(token.content),
    )
    for (const token of state.tokens.flatMap((block) => block.children ?? [])) {
      const href = token.type === "link_open" ? token.attrGet("href") : null
      if (href) token.attrSet("href", siteLink(href))
    }
  })
}
