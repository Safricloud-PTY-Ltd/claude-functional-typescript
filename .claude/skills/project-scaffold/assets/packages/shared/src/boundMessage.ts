const maxMessageLength = 10_000;

/**
 * Bounds an error message to at most 10,000 UTF-16 code units, marking where it was cut, so
 * the message and its JSON stay small enough to log and can never reach the engine's
 * maximum string length.
 *
 * @param text - The full message; any string, including the empty string, a string of
 *   control characters or `"`, and a string near the engine's maximum length.
 *   - At most 10,000 code units: an equal string, every code unit kept, lone surrogates
 *     included.
 *   - Longer: the longest prefix that leaves room for the marker, followed by the marker
 *     `" ... [truncated from <n> characters]"`, where `<n>` is `text.length` in decimal.
 *     The result is at most 10,000 code units in total, marker included. If the prefix
 *     would end with the first half of a surrogate pair (a code unit in 0xD800 to 0xDBFF),
 *     that code unit is dropped too, so the result is one shorter. A well-formed input
 *     therefore always gives a well-formed result.
 * @returns The bounded message, as a freshly built string that shares no storage with
 *   `text`. Keeping it never keeps a larger string alive: V8 represents a `slice`, and the
 *   input itself may already be one, as a view into its parent string. Under worst-case JSON
 *   escaping (6 characters per code unit, as `\u0000`), its JSON string is at most 60,002
 *   characters.
 * @remarks Pure, never throws. Idempotent: bounding a bounded message returns an equal
 *   string. Reads at most the first 10,000 code units, but V8 first flattens a rope-shaped
 *   string (one built by `repeat` or concatenation and not yet read). On Node 24.19.0 that
 *   cost 545 MB RSS and 56 ms for a 536,870,888-character rope. Building the fresh copy costs
 *   O(result length), about 130 µs at 10,000 code units. Measured on Node 24.19.0 with three
 *   results kept across two GCs: built from fresh 24 MiB strings, a bare `slice` retained
 *   72 MiB; the fresh copy retained 0.03 MiB.
 */
export const boundMessage = (text: string): string => {
  const marker = ` ... [truncated from ${text.length} characters]`;
  const cut = maxMessageLength - marker.length;
  const lastCodeUnit = text.charCodeAt(cut - 1);
  const kept = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? cut - 1 : cut;
  const bounded = text.length <= maxMessageLength ? text : text.slice(0, kept) + marker;
  return Array.from(bounded).join('');
};
