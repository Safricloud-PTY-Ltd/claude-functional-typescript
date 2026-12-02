import { boundMessage } from './boundMessage.ts';
import { describeCause } from './describeCause.ts';

/**
 * The error kind for failures nobody planned for: a thrown exception at the shell
 * edge, a rejected promise from a library, a broken invariant. Made only by
 * `toUnexpected`, which freezes it, bounds its `message` to 10,000 characters, and makes it
 * safe to `JSON.stringify`.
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
 *   (`'Unexpected'`), `message` and `cause`. `message` is `boundMessage(describeCause(cause))`:
 *   the cause's description, cut to at most 10,000 characters with a
 *   `" ... [truncated from <n> characters]"` marker when longer. It is captured once, at
 *   wrapping. `cause` is the very value passed, not a copy and not bounded. The value is
 *   frozen (`Object.isFrozen` is true). It also has a non-enumerable, non-writable own
 *   `toJSON` returning `{ kind, message }` with the same captured `message`, so
 *   `JSON.stringify` of it is always `{"kind":"Unexpected","message":<message>}`. That is
 *   at most 60,034 characters even when every message character escapes to six, so it
 *   never throws. The cause never reaches the JSON, and no stack is included.
 * @remarks Never throws, for any cause. Freezes only the wrapper: the cause belongs to
 *   whoever threw it, and is neither frozen nor copied. Reading the cause's `message` or
 *   `name` can run a getter or proxy trap with observable side effects, so `message` can
 *   differ between two calls on the same cause. If that read throws, the value still has
 *   the original cause, and both neverthrow mappers still produce an `Err`. Cost is as
 *   `describeCause` and `boundMessage` state; a near-limit rope-shaped description is
 *   flattened once while bounding.
 */
export const toUnexpected = (cause: unknown): Unexpected => {
  const kind = 'Unexpected';
  const message = boundMessage(describeCause(cause));
  return Object.freeze(
    Object.defineProperty({ kind, message, cause } satisfies Unexpected, 'toJSON', {
      value: () => ({ kind, message }),
    }),
  );
};
