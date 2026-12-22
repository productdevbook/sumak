# Stability

What a sumak release may change, and how it is announced. The changes of each release are in [CHANGELOG.md](./CHANGELOG.md), and the code to change is in [MIGRATION.md](./MIGRATION.md).

## Before 1.0

Breaking changes ship only in minor releases, each with a section in MIGRATION.md.

## From 1.0

sumak follows [semantic versioning](https://semver.org) on the exports the API report marks `stable`. The report is the directory [api](./api): one file for each entry of the package, with every export marked `stable` or `experimental`.

| Change                                                                     | Release                                                        |
| -------------------------------------------------------------------------- | -------------------------------------------------------------- |
| A `stable` export changes in a way that breaks a caller                    | a major                                                        |
| A `stable` export is removed                                               | a major, after at least one minor in which it is `@deprecated` |
| An `experimental` export changes                                           | a minor                                                        |
| The parameters or the meaning of generated SQL change                      | a major                                                        |
| The text of generated SQL changes: white space, parentheses, alias quoting | not a breaking change                                          |
| The minimum version of a runtime, TypeScript or a database goes up         | a major                                                        |

The minimum versions are in the [requirements](./README.md#requirements). A pull request that changes the SQL snapshots under `bench/__snapshots__/` needs the label `sql-output`.
