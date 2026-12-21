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
bun run typecheck      # tsc --noEmit
bun run test           # lint, typecheck and every vitest file
bun run build          # dist/, with source and declaration maps
bun run api            # after a build: rewrites api/*.api.md; commit the result
bun run test:jsdoc     # after a build: type-checks the samples in JSDoc
bun run types:budget   # after a build: instantiations against bench/types/baseline.json
bun run size           # after a build: bundle size against bench/size.json
```

A pull request runs all of them, and the suites under `test/integration/dockerized` against every supported database version. `bun run types:budget --update` and `bun run size --update` rewrite a budget; do that only when the growth is meant, in the pull request that causes it.

To try the package as a user gets it:

```bash
npm pack
bun run smoke node sumak-*.tgz
```

## Rules

[AGENTS.md](./AGENTS.md) describes the architecture and the code conventions. The ones a change meets most often:

- sumak has no runtime dependencies. Do not add one.
- Every change has a test, next to its peers under `test/`, which mirrors `src/`. SQL is asserted as text for each dialect the change touches.
- User values are parameters. They never become SQL text.
- Dialect differences belong in the printers, not in the builders.

## Commits

Commit subjects and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org), in lower case: `feat:`, `fix:`, `perf:`, `docs:`, `test:`, `refactor:`, `build:`, `ci:`, `chore:`. A breaking change has a `!`, as in `feat!:`, and a section in `MIGRATION.md`.
