/**
 * A client puts what it was given in its errors, and a CI log keeps them. The password can hold an
 * `@` or a `/` that nobody escaped, so everything up to the last `@` goes; a web address and a file
 * path can have one of their own.
 */
const CREDENTIALS = /\b(?!file:|https?:)([a-z][a-z\d+.-]*:\/\/)[^\s"'`]*@/gi
const WEB_CREDENTIALS = /\b(https?:\/\/)[^\s"'`/]*@/gi
const PAIR =
  /\b(password|passwd|pwd|auth_?token|access_?token|token|secret|api_?key)(?:(=)(?:\{[^}]*\}|"[^"]*"|'[^']*'|[^\s;&,"'`)]+)|(:\s*)(?:"[^"]*"|'[^']*'))/gi

/** The text without the credentials of a connection string. */
export function withoutSecrets(text: string): string {
  return text
    .replace(CREDENTIALS, "$1***@")
    .replace(WEB_CREDENTIALS, "$1***@")
    .replace(
      PAIR,
      (_, key: string, equals?: string, colon?: string) => `${key}${equals ?? colon}***`,
    )
}
