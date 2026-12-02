import { fromThrowable } from 'neverthrow';

/**
 * Describes a non-null object or function cause by its `message` and `name`, as
 * `describeCause` specifies for those. When `message` is a string: `"<name>: <message>"` if
 * `name` is a non-empty string and `message` is non-empty, `"<name>"` if `name` is a
 * non-empty string and `message` is empty, otherwise `"<message>"`, so a missing or
 * non-string `name` is ignored. Otherwise `"non-Error object"` or `"non-Error function"`.
 *
 * @param cause - A non-null object or a function; cyclic and null-prototype ones included.
 * @returns The description.
 * @remarks Reads `message` at most once, and `name` at most once and only when `message` is
 *   a string. Calls no conversion method of the cause. Throws whatever those reads throw
 *   (a throwing getter or proxy trap, a revoked proxy); `describeCause` absorbs it.
 */
const describeObjectCause = (cause: object): string => {
  const message: unknown = Reflect.get(cause, 'message');
  if (typeof message !== 'string') return `non-Error ${typeof cause}`;

  const name: unknown = Reflect.get(cause, 'name');
  if (typeof name !== 'string' || name === '') return message;
  return message === '' ? name : `${name}: ${message}`;
};

/**
 * Describes anything thrown or rejected as a human-readable string, without ever calling
 * the cause's own conversion methods and without ever throwing.
 *
 * @param cause - Whatever was thrown or rejected; any value at all, including `null`,
 *   `undefined`, symbols, bigints, functions, cyclic objects and null-prototype objects.
 *   - A string is returned unchanged, the empty string included.
 *   - An object or function whose `message` property (own or inherited) is a string is
 *     described by this rule: `"<name>: <message>"` when `name` is a non-empty string and
 *     `message` is non-empty; `"<name>"` when `name` is a non-empty string and `message` is
 *     empty; otherwise `"<message>"`. A missing or non-string `name` is ignored, never
 *     defaulted or converted. So `new Error('boom')` is `"Error: boom"`, `new TypeError()` is
 *     `"TypeError"`, and `{ message: 'x' }` and `{ name: 42, message: 'x' }` are both `"x"`.
 *     That differs from `Error.prototype.toString`, which gives `"Error: x"` and `"42: x"`;
 *     the two agree whenever `name` is a non-empty string.
 *   - Any other object is `"non-Error object"`; any other function is `"non-Error function"`.
 *   - An object or function whose `message` or `name` read throws (a throwing getter, a
 *     proxy whose `get` trap throws, a revoked proxy) is also `"non-Error object"` or
 *     `"non-Error function"`, by `typeof`. What the read threw is discarded.
 *   - `null` is `"null"` and `undefined` is `"undefined"`.
 *   - A number, boolean or bigint is `String(cause)` (so `1n` is `"1"`, `NaN` is `"NaN"`,
 *     `-0` is `"0"`); a symbol is its description form, e.g. `"Symbol(x)"`.
 *   - A primitive whose conversion throws is `"non-Error <typeof cause>"`. Only a symbol can:
 *     `"Symbol(" + description + ")"` throws a `RangeError` once it would exceed the engine's
 *     maximum string length (`buffer.constants.MAX_STRING_LENGTH`, 536,870,888 on Node
 *     24.19.0), so a symbol with a description longer than that limit minus 8 is
 *     `"non-Error symbol"`. A bigint can't reach the limit: V8 refuses one of 2^30 bits, about
 *     323 million digits. The object branch's own formatting is covered by the read fallback
 *     above.
 * @returns The description.
 * @remarks Never throws, for any value. Never calls the cause's `toString`, `valueOf`,
 *   `toJSON` or `Symbol.toPrimitive`. It reads the cause's `message` and `name` properties,
 *   each at most once. Those reads run whatever getter or proxy trap sits behind them, with
 *   any side effects it has, so two calls on the same cause can differ. Apart from those
 *   reads it is pure. At most two property reads. Formatting a bigint takes time and space
 *   that grow with its size: a 4-million-bit bigint took 185 ms on Node 24.
 */
export const describeCause = (cause: unknown): string => {
  if (typeof cause === 'string') return cause;
  if (
    typeof cause === 'number' ||
    typeof cause === 'boolean' ||
    typeof cause === 'bigint' ||
    typeof cause === 'symbol' ||
    typeof cause === 'undefined'
  ) {
    return fromThrowable(String)(cause).unwrapOr(`non-Error ${typeof cause}`);
  }
  return cause
    ? fromThrowable(describeObjectCause)(cause).unwrapOr(`non-Error ${typeof cause}`)
    : 'null';
};
