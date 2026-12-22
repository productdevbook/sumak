# Contributing

Report a vulnerability through [SECURITY.md](./SECURITY.md), never in a public issue.

## Setup

sumak uses [Bun](https://bun.sh) as its package manager; the version is `packageManager` in `package.json`.

```bash
bun install
```

## Checks

```bash
bun run lint           # oxlint and oxfmt --check; bun run lint:fix writes the fixes
bun run typecheck      # tsc -b, without output: src, tests, clients and Bun
bun run test           # lint, typecheck and every vitest file
bun run build          # dist/, with source and declaration maps
bun run api            # after a build: rewrites api/*.api.md; commit the result
bun run test:jsdoc     # after a build: type-checks the samples in JSDoc
bun run test:docs      # after a build: type-checks the snippets of README, MIGRATION and docs/ and compares their SQL
bun run docs:reference # run after the api script: rewrites the generated pages and tables of docs/; commit the result
bun run types:budget   # after a build: instantiations against bench/types/baseline.json
bun run size           # after a build: bundle size against bench/size.json
```

A pull request runs all of them, and the suites under `test/integration/dockerized` against every supported database version. `bun run types:budget --update` and `bun run size --update` rewrite a budget; do that only when the growth is meant, in the pull request that causes it.

To try the package as a user gets it:

```bash
npm pack
bun run smoke node sumak-*.tgz
```

## Snippets in the documentation

`bun run test:docs` reads every TypeScript fence of `README.md`, `MIGRATION.md` and `docs/`. The word after the backticks says what happens to it:

- `ts` is type-checked. When a comment below a statement is SQL, the block runs too, and the SQL and `// params: [...]` must be what sumak prints. A statement that ends in `.toSQL()` needs such a comment.
- `ts norun` is type-checked only, `ts old` is skipped.
- `ts quickstart` is the one block of README that CI also runs in an empty project; its last comment is what it must print.

A comment that starts with a database, as in `// MySQL: SELECT ...`, is compared with the same statement on that database; below a schema it is compared with the DDL.

What a reader does not need to see goes in an HTML comment above the fence. The code starts on the next line and ends at a line `-->`:

- `<!-- docs:setup` is put in front of the next fence only.
- `<!-- docs:prelude name` gives its values to every fence below it, on top of the preludes before it. `<!-- docs:prelude name -->` with no code makes the next fence the prelude, and `<!-- docs:use name -->` goes back to an earlier one. `<!-- docs:use getting-started#instances -->` takes one of another page.
- `<!-- docs:file path` writes a file the next fence imports.

## The documentation site

The pages are in `docs/`; `docs/.vitepress/sidebar.ts` lists them, and a page that is not there fails a test. Links between pages are relative and name the `.md` file, so they work on GitHub too. The site has its own dependencies, and its playground bundles the `dist/` of the repository, so build that first:

```bash
bun run build
cd docs
bun install
bun run dev
```

The site loads nothing from another host: no web font, no tracker, no icon service.

## Rules

[AGENTS.md](./AGENTS.md) describes the architecture and the code conventions. The ones a change meets most often:

- sumak has no runtime dependencies. Do not add one.
- Every change has a test, next to its peers under `test/`, which mirrors `src/`. SQL is asserted as text for each dialect the change touches.
- User values are parameters. They never become SQL text.
- Dialect differences belong in the printers, not in the builders.

## Commits

Commit subjects and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org), in lower case: `feat:`, `fix:`, `perf:`, `docs:`, `test:`, `refactor:`, `build:`, `ci:`, `chore:`. A breaking change has a `!`, as in `feat!:`, and a section in `MIGRATION.md`.

A pull request is squashed: its title and description become the commit, and the commit becomes a line of [CHANGELOG.md](./CHANGELOG.md). The description of a breaking change says what changes and ends with the trailer `Migration`, which names the anchor of that section:

```text
feat!: limits are parameters

LIMIT and OFFSET are bound, so a statement has one or two more parameters.

Migration: #limits-are-parameters
```

Write the trailer once for each section when there are several. A pull request with a `!` fails without a description, without the trailer, or when `MIGRATION.md` has no such heading.

A pull request that changes a file under `bench/__snapshots__/` fails until it has the label `sql-output`. What a release may change is in [STABILITY.md](./STABILITY.md).

## Releases

`bun run release` checks the commits since the last tag, runs the tests, raises the version, writes its section of `CHANGELOG.md`, and commits, tags and pushes. By hand it is the same order: raise the version in `package.json`, run `bun run changelog`, commit both files as `chore: release vX.Y.Z`, and push the tag. A tag whose commit has no section for its version is not published.
