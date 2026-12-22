const PAGE = "https://github.com/productdevbook/sumak/blob/main/MIGRATION.md"

/** The headings of MIGRATION.md the codemod points to. */
export const HEADINGS = [
  "The config takes the sumak instance",
  "Statements that lose data need --yes",
  "The migrate commands",
  "Database errors",
  "Streams",
  "Driver capabilities",
  "Named column checks",
  "queryLimit limits the statement only",
  "Logs, events and OpenTelemetry",
  "Introspection and the CLI",
  "Column names",
  "Dialect versions",
  "MySQL, SQLite and SQL Server types",
  "Namespaces",
  "Errors",
  "Entries and names",
  "Values in and out",
  "Queries and printing",
  "Pipeline and plugins",
  "Drivers and transactions",
] as const

export type Heading = (typeof HEADINGS)[number]

/** The anchor GitHub gives a heading. */
export function anchorOf(heading: string): string {
  return heading
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N} _-]/gu, "")
    .replaceAll(" ", "-")
}

export const linkTo = (heading: Heading): string => `${PAGE}#${anchorOf(heading)}`
