import { levels } from "../outline.ts"
import type { ParsedFile } from "../parse.ts"
import { SqlFileProblem } from "../problem.ts"

/** Reserved words that begin a statement and stand nowhere in a query or a write. */
const OTHER_STATEMENTS = new Set(
  (
    "ALTER BACKUP BEGIN CHECKPOINT COMMIT CREATE DBCC DECLARE DENY DROP EXEC EXECUTE GOTO GRANT IF " +
    "KILL PRINT RAISERROR RECONFIGURE RESTORE RETURN REVOKE ROLLBACK SAVE SHUTDOWN TRUNCATE USE " +
    "WAITFOR WHILE"
  ).split(" "),
)

const VERBS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE"])
const BETWEEN_SELECTS = new Set(["UNION", "ALL", "EXCEPT", "INTERSECT"])

/** SQL Server needs no semicolon between two statements, so a second one is looked for by its verb. */
export function assertOneStatement(file: ParsedFile): void {
  const entries = levels(file.tokens)
  let verb: string | undefined
  let rows = false
  for (const [i, { token, depth, word }] of entries.entries()) {
    if (depth > 0) continue
    if (OTHER_STATEMENTS.has(word)) {
      throw new SqlFileProblem(`a SQL file holds no ${word}`, token)
    }
    if (word === "VALUES") rows = true
    if (!VERBS.has(word)) continue
    const before = entries[i - 1]?.word ?? ""
    if (verb === undefined) {
      verb = word
      rows = word === "SELECT"
      continue
    }
    const goesOn =
      before === "THEN" ||
      (word === "MERGE" && entries[i + 1]?.word === "JOIN") ||
      (word === "SELECT" && (BETWEEN_SELECTS.has(before) || (verb === "INSERT" && !rows)))
    if (!goesOn) {
      throw new SqlFileProblem("a SQL file holds one statement; a second one starts here", token)
    }
    if (word === "SELECT") rows = true
  }
}
