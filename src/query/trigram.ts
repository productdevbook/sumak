import type { PlaceholderMarker } from "../builder/compiled.ts"
import { booleanResultCodec, numberCodec } from "../schema/codec.ts"
import type { Expression } from "./expression.ts"
import type { Arg, Maybe } from "./functions.ts"
import { ruleCall, typedOperand } from "./rule-call.ts"

/**
 * A text of a trigram function: a value, a column or an expression.
 *
 * @example
 * ```ts
 * import type { TrigramArg } from "sumak/pg"
 *
 * const word: TrigramArg = "jon"
 * ```
 */
export type TrigramArg = Arg<string | null> | PlaceholderMarker

const operand = (value: unknown) => typedOperand(value, "text")

function matches<R>(name: string, operator: string, a: unknown, b: unknown): Expression<R> {
  return ruleCall(name, [operand(a), operand(b)], {
    feature: "TRIGRAM_SEARCH",
    operator,
    result: booleanResultCodec,
  })
}

function measured<R>(name: string, a: unknown, b: unknown, operator?: string): Expression<R> {
  return ruleCall(name, [operand(a), operand(b)], {
    feature: "TRIGRAM_SEARCH",
    ...(operator === undefined ? {} : { operator }),
    result: numberCodec,
  })
}

/**
 * True when two texts share enough trigrams (`%` of `pg_trgm`), so a misspelled word finds the right
 * one. The share has to be above `pg_trgm.similarity_threshold`, 0.3 by default. An index with
 * `gin_trgm_ops` or `gist_trgm_ops` serves it; the database needs `CREATE EXTENSION pg_trgm`.
 *
 * @example
 * ```ts
 * import { trigramSimilar } from "sumak/pg"
 *
 * db.selectFrom("users").select("id").where(({ users }) => trigramSimilar(users.name, "jon")).toSQL()
 * // SELECT "id" FROM "users" WHERE ("name" % $1::text)
 * ```
 */
export function trigramSimilar<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  other: B,
): Expression<Maybe<A | B, boolean>> {
  return matches("similarity_op", "%", text, other)
}

/**
 * True when a part of `text` is similar to `word` (`%>` of `pg_trgm`): the way to find one word in a
 * longer text. The threshold is `pg_trgm.word_similarity_threshold`, 0.6 by default. The two trigram
 * operator classes serve it.
 *
 * @example
 * ```ts
 * import { trigramWordSimilar } from "sumak/pg"
 *
 * db.selectFrom("users").select("id").where(({ users }) => trigramWordSimilar(users.bio, "enginer")).toSQL()
 * // SELECT "id" FROM "users" WHERE ("bio" %> $1::text)
 * ```
 */
export function trigramWordSimilar<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  word: B,
): Expression<Maybe<A | B, boolean>> {
  return matches("word_similarity_commutator_op", "%>", text, word)
}

/**
 * Like `trigramWordSimilar`, but the part of `text` starts and ends at whole words (`%>>` of
 * `pg_trgm`). The threshold is `pg_trgm.strict_word_similarity_threshold`, 0.5 by default.
 *
 * @example
 * ```ts
 * import { trigramStrictWordSimilar } from "sumak/pg"
 *
 * db.selectFrom("users").select("id").where(({ users }) => trigramStrictWordSimilar(users.bio, "enginer")).toSQL()
 * // SELECT "id" FROM "users" WHERE ("bio" %>> $1::text)
 * ```
 */
export function trigramStrictWordSimilar<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  word: B,
): Expression<Maybe<A | B, boolean>> {
  return matches("strict_word_similarity_commutator_op", "%>>", text, word)
}

/**
 * How similar two texts are, from 0 (no trigram in common) to 1. No index serves it: filter with
 * `trigramSimilar` and order by `trigramDistance`.
 *
 * @example
 * ```ts
 * import { trigramSimilarity } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ score: trigramSimilarity(users.name, "jon") })).toSQL()
 * // SELECT similarity("name", $1::text) AS "score" FROM "users"
 * ```
 */
export function trigramSimilarity<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  other: B,
): Expression<Maybe<A | B, number>> {
  return measured("similarity", text, other)
}

/**
 * How similar `word` is to the most similar part of `text`, from 0 to 1.
 *
 * @example
 * ```ts
 * import { trigramWordSimilarity } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ score: trigramWordSimilarity(users.bio, "enginer") })).toSQL()
 * // SELECT word_similarity($1::text, "bio") AS "score" FROM "users"
 * ```
 */
export function trigramWordSimilarity<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  word: B,
): Expression<Maybe<A | B, number>> {
  return measured("word_similarity", word, text)
}

/**
 * How similar `word` is to the most similar run of whole words of `text`, from 0 to 1.
 *
 * @example
 * ```ts
 * import { trigramStrictWordSimilarity } from "sumak/pg"
 *
 * db.selectFrom("users").select(({ users }) => ({ score: trigramStrictWordSimilarity(users.bio, "enginer") })).toSQL()
 * // SELECT strict_word_similarity($1::text, "bio") AS "score" FROM "users"
 * ```
 */
export function trigramStrictWordSimilarity<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  word: B,
): Expression<Maybe<A | B, number>> {
  return measured("strict_word_similarity", word, text)
}

/**
 * 1 minus `trigramSimilarity` (`<->` of `pg_trgm`), so the most similar text comes first in an
 * ascending order. A `gist_trgm_ops` index serves that order, a `gin_trgm_ops` index does not.
 *
 * @example
 * ```ts
 * import { trigramDistance } from "sumak/pg"
 *
 * db.selectFrom("users").select("id").orderBy(({ users }) => trigramDistance(users.name, "jon")).limit(5).toSQL()
 * // SELECT "id" FROM "users" ORDER BY ("name" <-> $1::text) ASC LIMIT $2
 * ```
 */
export function trigramDistance<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  other: B,
): Expression<Maybe<A | B, number>> {
  return measured("similarity_dist", text, other, "<->")
}

/**
 * 1 minus `trigramWordSimilarity` (`<->>` of `pg_trgm`). A `gist_trgm_ops` index serves an ascending
 * order by it.
 *
 * @example
 * ```ts
 * import { trigramWordDistance } from "sumak/pg"
 *
 * db.selectFrom("users").select("id").orderBy(({ users }) => trigramWordDistance(users.bio, "enginer")).limit(5).toSQL()
 * // SELECT "id" FROM "users" ORDER BY ("bio" <->> $1::text) ASC LIMIT $2
 * ```
 */
export function trigramWordDistance<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  word: B,
): Expression<Maybe<A | B, number>> {
  return measured("word_similarity_dist_commutator_op", text, word, "<->>")
}

/**
 * 1 minus `trigramStrictWordSimilarity` (`<->>>` of `pg_trgm`). A `gist_trgm_ops` index serves an
 * ascending order by it.
 *
 * @example
 * ```ts
 * import { trigramStrictWordDistance } from "sumak/pg"
 *
 * db.selectFrom("users").select("id").orderBy(({ users }) => trigramStrictWordDistance(users.bio, "enginer")).limit(5).toSQL()
 * // SELECT "id" FROM "users" ORDER BY ("bio" <->>> $1::text) ASC LIMIT $2
 * ```
 */
export function trigramStrictWordDistance<A extends TrigramArg, B extends TrigramArg>(
  text: A,
  word: B,
): Expression<Maybe<A | B, number>> {
  return measured("strict_word_similarity_dist_commutator_op", text, word, "<->>>")
}
