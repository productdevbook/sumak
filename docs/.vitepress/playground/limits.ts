/** The most characters of SQL, parameters or an error the page shows. */
export const MAX_OUTPUT = 100_000
/** The most characters of one message of TypeScript. */
export const MAX_MESSAGE = 2000
/** The most problems shown for one editor. */
export const MAX_PROBLEMS = 50

/** Code of a URL can make a text of any length, and drawing it would stop the page. */
export function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}
