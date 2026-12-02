import { describeCause } from './describeCause.ts';

/**
 * The error kind for failures nobody planned for: a thrown exception at the shell
 * edge, a rejected promise from a library, a broken invariant. Made only by
 * `toUnexpected`, which freezes it and makes it safe to `JSON.stringify`.
 */
export type Unexpected = {
  readonly kind: 'Unexpected';
  readonly message: string;
  readonly cause: unknown;
};

/**
 * Wraps anything thrown or rejected into a frozen, serialisable `Unexpected` error
 * value. Usable directly as `ResultAsync.fromPromise(p, toUnexpected)` and
 * `Result.fromThrowable(fn, toUnexpected)`.
 *
 * @param cause - Whatever was thrown or rejected; any value at all, including
 *   `undefined`, bigints, symbols, cyclic objects and null-prototype objects.
 * @returns An `Unexpected` whose own enumerable properties are exactly `kind`
 *   (`'Unexpected'`), `message` (the cause as `describeCause` describes it) and `cause`
 *   (the very value passed, not a copy). It is frozen (`Object.isFrozen` is true). It also
 *   has a non-enumerable, non-writable own `toJSON`, so `JSON.stringify` of it is always
 *   `{"kind":"Unexpected","message":<message>}`. The cause never reaches the JSON, and no
 *   stack is included.
 * @remarks Never throws, for any cause. Freezes only the wrapper: the cause belongs to
 *   whoever threw it, and is neither frozen nor copied. Reading the cause's `message` or
 *   `name` can run a getter or proxy trap with observable side effects, so `message` can
 *   differ between two calls on the same cause. If that read throws, the value still has
 *   the original cause, and both neverthrow mappers still produce an `Err`. Cost is as
 *   `describeCause` states.
 */
export const toUnexpected = (cause: unknown): Unexpected => {
  const kind = 'Unexpected';
  const message = describeCause(cause);
  return Object.freeze(
    Object.defineProperty({ kind, message, cause } satisfies Unexpected, 'toJSON', {
      value: () => ({ kind, message }),
    }),
  );
};
