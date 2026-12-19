import type { FeatureName, Supports } from "../dialect/features.ts"
import type { Problem } from "../schema/schema-types.ts"
import type { SQLDialect } from "../types.ts"

/** The type a gated method asks of `this`: it names the feature and the dialect, so the error reads as a sentence. */
export type Blocked<
  What extends string,
  D extends string,
> = Problem<`${What} is not available on ${D}`>

/**
 * Put this on the `this` parameter of a method. It is `unknown` (always satisfied) unless `Ok` is
 * definitely `false`, so code that is generic over the dialect still compiles.
 */
export type Gate<D extends SQLDialect, Ok extends boolean, What extends string> = [Ok] extends [
  false,
]
  ? Blocked<What, D>
  : unknown

/** `Gate` for one entry of the feature matrix in `src/dialect/features.ts`. */
export type Needs<D extends SQLDialect, F extends FeatureName, What extends string> = Gate<
  D,
  Supports<D, F>,
  What
>

/** True when `D` is one of `Allowed`. */
export type In<D extends SQLDialect, Allowed extends SQLDialect> = D extends Allowed ? true : false

/** True when any of the flags is true. */
export type AnyOf<A extends boolean, B extends boolean> = true extends A | B ? true : false
