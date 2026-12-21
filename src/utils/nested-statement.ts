let nested = false

/**
 * Compile a query that is printed inside another statement, such as the SELECT of a CREATE VIEW:
 * what applies to a whole statement is left out.
 *
 * @internal
 */
export function asNestedStatement<T>(run: () => T): T {
  const outer = nested
  nested = true
  try {
    return run()
  } finally {
    nested = outer
  }
}

/** @internal */
export function inNestedStatement(): boolean {
  return nested
}
