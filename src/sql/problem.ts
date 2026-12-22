import { InvalidQueryError } from "../errors.ts"

/** A stretch of the SQL file, in UTF-16 units. */
export interface Span {
  readonly start: number
  readonly end: number
}

/** What is wrong with a SQL file, and where in it. */
export class SqlFileProblem extends InvalidQueryError {
  readonly span: Span

  constructor(message: string, span: Span) {
    super(message)
    this.name = "SqlFileProblem"
    this.span = span
  }
}
