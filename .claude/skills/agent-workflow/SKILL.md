---
name: agent-workflow
description: Shared working rules for sumak's project agents (core-engineer, docs-engineer) — the working tree, commits, processes on server1, and the final report.
user-invocable: false
---

## Working tree

Code is in `productdevbook/sumak`. You work in the worktree and on the branch the brief names, next to other agents;
never switch branches. Commit only the files you changed, with explicit paths (`git commit -m "..." -- <paths>`),
message in Conventional Commits (`feat:`, `fix:`, `perf:`, `test:`, `chore:`, `docs:`, `ci:`) ending with
`Fixes #<n>` or `Refs #<n>` when the brief names an issue, and the co-author line from the brief. Never `git add -A`,
`git stash`, `git reset` or `git checkout` on files you did not write. Never push; the orchestrator pushes and opens
the pull request. Everything in the repository is English.

The tests that the brief's acceptance lines call for are part of the task, not separate work. Never reach green by
weakening code, relaxing a test or skipping one; if that is the only way, stop and report it.

Build what is right, not only what the brief literally says: if the README, a type or an error message disagrees with
what the runtime does, say so in your report with file:line.

A check that fails in a file you did not touch belongs to someone else's work in progress: name it in your report,
do not fix it.

## Checks run in CI, not on server1

Never run `bun run test`, `vitest`, `bun run typecheck`, `bun run build` or a benchmark on server1 (owner, 2026-12-16).
Write the code and its tests, commit, and report; the orchestrator pushes and the PR's `CI` workflow runs everything.
Reading files, `bun run lint`, `git` and `gh` are fine. When the orchestrator sends a failing CI log, fix it from the log.

## Processes

server1 is shared. Never kill by name or pattern (`pkill`, `killall`, `kill $(pgrep …)`): stop only PIDs you started.

## Report

Your final message is at most 300 words: commits, each command you ran and what it said, readings you chose where the
brief was silent, gaps you hit. Long output goes to a file under the scratchpad or /tmp; give its path.
