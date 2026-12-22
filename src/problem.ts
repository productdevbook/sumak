/**
 * A type no value fits, whose key is a message. When a call is refused, the compiler prints the
 * message as the property that is missing. The `this` types of the builders use it, and so can a
 * helper of your own.
 *
 * ```ts
 * import type { Problem } from "sumak"
 *
 * type NonEmpty<T extends string> = T extends "" ? Problem<"tag() needs a name: pass one"> : T
 *
 * declare function tag<T extends string>(name: T & NonEmpty<T>): void
 *
 * tag("a")
 * ```
 */
export type Problem<Message extends string> = { readonly [M in Message]: never }
