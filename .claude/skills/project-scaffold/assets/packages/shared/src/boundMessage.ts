const maxMessageLength = 10_000;

/**
 * Bounds an error message to at most 10,000 UTF-16 code units, marking where it was cut, so
 * the message and its JSON stay small enough to log and can never reach the engine's
 * maximum string length.
 *
 * @param text - The full message; any string, including the empty string, a string of
 *   control characters or `"`, and a string near the engine's maximum length.
 *   - At most 10,000 code units: returned unchanged.
 *   - Longer: the longest prefix that leaves room for the marker, followed by the marker
 *     `" ... [truncated from <n> characters]"`, where `<n>` is `text.length` in decimal.
 *     The result is at most 10,000 code units in total, marker included. If the prefix
 *     would end with the first half of a surrogate pair (a code unit in 0xD800 to 0xDBFF),
 *     that code unit is dropped too, so the result is one shorter. A well-formed input
 *     therefore always gives a well-formed result.
 * @returns The bounded message. Under worst-case JSON escaping (6 characters per code unit,
 *   as `\u0000`), its JSON string is at most 60,002 characters.
 * @remarks Pure, never throws. Idempotent: bounding a bounded message returns it unchanged.
 *   Reads at most the first 10,000 code units, but V8 first flattens a rope-shaped string
 *   (one built by `repeat` or concatenation and not yet read). On Node 24.19.0 that cost
 *   545 MB RSS and 56 ms for a 536,870,888-character rope.
 */
export const boundMessage = (text: string): string => {
  if (text.length <= maxMessageLength) return text;

  const marker = ` ... [truncated from ${text.length} characters]`;
  const cut = maxMessageLength - marker.length;
  const lastCodeUnit = text.charCodeAt(cut - 1);
  const kept = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? cut - 1 : cut;
  return text.slice(0, kept) + marker;
};
