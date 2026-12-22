import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"

const FILE = "CHANGELOG.md"
const REPOSITORY = "https://github.com/productdevbook/sumak"
const HEADER = `# Changelog

Written by \`scripts/changelog.ts\` from the commits of each release. The code to change for a breaking change is in [MIGRATION.md](MIGRATION.md).
`

const USAGE = `usage: node scripts/changelog.ts                    write the section of the version in package.json
       node scripts/changelog.ts --check            check the commits since the last tag
       node scripts/changelog.ts --pull-request     check PR_TITLE and PR_BODY
       node scripts/changelog.ts --release <tag>    check a tagged release and print its notes
       node scripts/changelog.ts --history <tag>... write the sections of released tags, oldest first`

export interface Commit {
  readonly hash?: string
  readonly subject: string
  readonly body: string
}

interface Entry {
  readonly kind: "Breaking" | "Features" | "Fixes"
  readonly text: string
}

const SUBJECT = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+?)(?:\s+\(#(\d+)\))?$/
const TRAILER = /^Migration:[ \t]*(.*)$/gim
const NOT_A_BODY =
  /^(?:(?:migration|co-authored-by|signed-off-by):.*|-+|.*generated with \[claude code\].*|)$/i

/** The anchors GitHub gives the headings of a Markdown file, and its `<a id>`s, with their titles. */
export function anchorsOf(markdown: string): Map<string, string> {
  const anchors = new Map<string, string>()
  const seen = new Map<string, number>()
  let fence: string | undefined
  for (const line of markdown.split(/\r?\n/)) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (mark !== undefined && (fence === undefined || mark.startsWith(fence))) {
      fence = fence === undefined ? mark : undefined
      continue
    }
    if (fence !== undefined) continue
    const id = /<a id="([^"]+)">/.exec(line)?.[1]
    if (id !== undefined) anchors.set(id, id)
    const title = /^#{1,6}\s+(.+?)\s*$/.exec(line)?.[1]?.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    if (title === undefined) continue
    const slug = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-")
    const count = seen.get(slug) ?? 0
    seen.set(slug, count + 1)
    anchors.set(count === 0 ? slug : `${slug}-${count}`, title)
  }
  return anchors
}

const isBreaking = (subject: string): boolean => /^\w+(?:\([^)]*\))?!:/.test(subject)

const migrationAnchors = (body: string): string[] =>
  [...body.replaceAll("\r\n", "\n").matchAll(TRAILER)].map((match) => match[1]!.trim())

/** What keeps a commit out of the changelog: only a breaking one can have problems. */
export function commitProblems(commit: Commit, anchors: ReadonlyMap<string, string>): string[] {
  if (!isBreaking(commit.subject)) return []
  const problems: string[] = []
  const body = commit.body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)
  if (body.every((line) => NOT_A_BODY.test(line.trim())))
    problems.push("a breaking change needs a body that says what changes")
  const named = migrationAnchors(commit.body)
  if (named.length === 0)
    problems.push(
      "a breaking change needs the trailer `Migration: #<anchor>`, a heading of MIGRATION.md",
    )
  for (const name of named) {
    if (!name.startsWith("#") || !anchors.has(name.slice(1)))
      problems.push(`\`Migration: ${name}\` names no heading of MIGRATION.md`)
  }
  return problems.map((problem) => `${commit.subject}: ${problem}`)
}

const escapeMarkdown = (text: string): string =>
  text
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/[<*[\]]/g, "\\$&")))
    .join("")

function entryOf(
  commit: Commit,
  anchors: ReadonlyMap<string, string>,
  guide: string | undefined,
): Entry | undefined {
  const [, type, scope, bang, text, number] = SUBJECT.exec(commit.subject) ?? []
  if (type === undefined) return undefined
  const kind = bang
    ? "Breaking"
    : type.toLowerCase() === "feat"
      ? "Features"
      : type.toLowerCase() === "fix"
        ? "Fixes"
        : undefined
  if (kind === undefined) return undefined
  const source =
    number === undefined
      ? `[${commit.hash!.slice(0, 7)}](${REPOSITORY}/commit/${commit.hash})`
      : `[#${number}](${REPOSITORY}/pull/${number})`
  const line = `- ${scope ? `${scope}: ` : ""}${escapeMarkdown(text!)} (${source})`
  if (kind !== "Breaking") return { kind, text: line }
  const named = migrationAnchors(commit.body).map((name) => name.slice(1))
  const links = (named.length === 0 && guide !== undefined ? [guide] : named).map(
    (anchor) => `[${anchors.get(anchor)}](MIGRATION.md#${anchor})`,
  )
  return { kind, text: `${line}. Migrate: ${links.join(", ")}` }
}

/** The guide of MIGRATION.md that ends at this version, as in `0.5 to 0.6`. */
function guideTo(version: string, anchors: ReadonlyMap<string, string>): string | undefined {
  const minor = version.split(".").slice(0, 2).join(".")
  return [...anchors].find(
    ([, title]) => /^\d+\.\d+ to /.test(title) && title.endsWith(` ${minor}`),
  )?.[0]
}

export interface Release {
  readonly version: string
  readonly date: string
  readonly commits: readonly Commit[]
}

/** With `history`, a breaking commit from before the trailer links the guide of its version. */
export function renderSection(
  release: Release,
  anchors: ReadonlyMap<string, string>,
  history = false,
): string {
  const guide = history ? guideTo(release.version, anchors) : undefined
  const entries = release.commits.flatMap((commit) => entryOf(commit, anchors, guide) ?? [])
  const lines = [`## ${release.version} (${release.date})`, ""]
  for (const kind of ["Breaking", "Features", "Fixes"] as const) {
    const found = entries.filter((entry) => entry.kind === kind)
    if (found.length > 0) lines.push(`### ${kind}`, "", ...found.map((entry) => entry.text), "")
  }
  if (entries.length === 0) lines.push("No breaking changes, features or fixes.", "")
  return lines.join("\n")
}

const versionOf = (section: string): string | undefined => /^## (\S+) \(/.exec(section)?.[1]
const sectionsOf = (changelog: string): string[] => changelog.split(/^(?=## )/m).slice(1)

export function sectionFor(changelog: string, version: string): string | undefined {
  return sectionsOf(changelog).find((section) => versionOf(section) === version)
}

/** Puts a section on top, or in the place of the one its version already has. */
export function insertSection(changelog: string, section: string): string {
  const sections = sectionsOf(changelog).map((old) => old.trimEnd() + "\n")
  const at = sections.findIndex((old) => versionOf(old) === versionOf(section))
  if (at < 0) sections.unshift(section)
  else sections[at] = section
  return [HEADER, ...sections].join("\n")
}

const git = (...args: string[]): string =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 }).trimEnd()

/** A final version starts at the last final one, so its section repeats what its prereleases held. */
const lastTag = (ref: string, version = ""): string => {
  const skipped = version.includes("-") ? [] : ["--exclude", "v*-*"]
  return git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", ...skipped, ref)
}

function commitsIn(range: string): Commit[] {
  return git("log", "--no-merges", "--format=%H%x1f%s%x1f%b%x1e", range)
    .split("\x1e")
    .map((record) => record.trim())
    .filter((record) => record !== "")
    .map((record) => {
      const [hash, subject, body] = record.split("\x1f")
      return { hash: hash!, subject: subject!, body: body ?? "" }
    })
}

function stopOn(problems: readonly string[]): void {
  if (problems.length === 0) return
  console.error(problems.join("\n"))
  process.exit(1)
}

function main(): void {
  const [mode, ...tags] = process.argv.slice(2)
  const anchors = anchorsOf(readFileSync("MIGRATION.md", "utf8"))
  const problemsOf = (commits: readonly Commit[]) =>
    commits.flatMap((c) => commitProblems(c, anchors))
  const read = () => (existsSync(FILE) ? readFileSync(FILE, "utf8") : HEADER)

  if (mode === undefined) {
    const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string }
    const last = lastTag("HEAD", version)
    if (last === `v${version}`)
      stopOn([`${last} is released: raise the version in package.json first`])
    const commits = commitsIn(`${last}..HEAD`)
    stopOn(problemsOf(commits))
    const date = new Date().toISOString().slice(0, 10)
    writeFileSync(FILE, insertSection(read(), renderSection({ version, date, commits }, anchors)))
  } else if (mode === "--check" && tags.length === 0) {
    stopOn(problemsOf(commitsIn(`${lastTag("HEAD")}..HEAD`)))
  } else if (mode === "--pull-request" && tags.length === 0) {
    const { PR_TITLE, PR_BODY } = process.env
    if (!PR_TITLE) stopOn(["PR_TITLE is not set"])
    stopOn(problemsOf([{ subject: PR_TITLE!, body: PR_BODY ?? "" }]))
  } else if (mode === "--release" && tags.length === 1) {
    const tag = tags[0]!
    const section = sectionFor(read(), tag.slice(1))
    stopOn([
      ...problemsOf(commitsIn(`${lastTag(`${tag}^`, tag)}..${tag}`)),
      ...(section === undefined ? [`${FILE} has no section for ${tag}`] : []),
    ])
    const notes = section!.split("\n").slice(1).join("\n").trim()
    console.log(notes.replaceAll("](MIGRATION.md#", `](${REPOSITORY}/blob/${tag}/MIGRATION.md#`))
  } else if (mode === "--history" && tags.length > 0) {
    let changelog = read()
    for (const tag of tags) {
      const release = {
        version: tag.slice(1),
        date: git("log", "-1", "--format=%cs", tag),
        commits: commitsIn(`${lastTag(`${tag}^`, tag)}..${tag}`),
      }
      changelog = insertSection(changelog, renderSection(release, anchors, true))
    }
    writeFileSync(FILE, changelog)
  } else stopOn([USAGE])
}

if (process.argv[1]?.endsWith("changelog.ts")) main()
