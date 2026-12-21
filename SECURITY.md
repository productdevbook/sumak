# Security policy

## Supported versions

| Release       | Security fixes                                                           |
| ------------- | ------------------------------------------------------------------------ |
| Before 1.0    | the latest minor                                                         |
| 1.0 and later | the latest minor, and the last minor of the previous major for 12 months |

## Reporting a vulnerability

Report it privately at https://github.com/productdevbook/sumak/security/advisories/new. Do not open a public issue.

Include the sumak version, the dialect, the code that builds the query and the SQL it produced.

- You get an answer within 7 days.
- You get a fix, or a plan for one, within 30 days.

## In scope

- SQL injection through the typed API.
- A way around `multiTenant`, `caslAuthz` or `softDelete` that the documentation does not list as not covered.
- A value that leaves the parameter array and becomes SQL text.
- Parameter values in an error message or in a redacted log.
- The release pipeline: the workflows in `.github/` and the published npm package.

## Out of scope

- `sql.unsafe` and `unsafeSqlFn` given untrusted text. They exist to print text as it is.
