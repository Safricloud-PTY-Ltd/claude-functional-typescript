import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { boundMessage } from './boundMessage.ts';

const cap = 10_000;
const markerFor = (length: number): string => ` ... [truncated from ${length} characters]`;
const longText = fc
  .string({ unit: 'binary', minLength: 10_001, maxLength: 30_000 })
  .filter((text) => text.length <= 30_000);

describe('boundMessage', () => {
  it.each([
    ['the empty string', ''],
    ['a single code unit', 'x'],
    ['exactly 10,000 code units', 'a'.repeat(cap)],
    ['an unpaired high surrogate below the cap', '\uD800'],
  ])('returns %s unchanged', (_label, input) => {
    expect(boundMessage(input)).toBe(input);
  });

  it.each([
    ['default', fc.string({ maxLength: cap })],
    ['binary', fc.string({ unit: 'binary', maxLength: cap })],
  ] as const)('preserves generated %s strings at or below the cap', (_label, strings) => {
    fc.assert(
      fc.property(
        strings.filter((input) => input.length <= cap),
        (input) => {
          expect(boundMessage(input)).toBe(input);
        },
      ),
    );
  });

  it('retains the longest prefix that fits the marker at 10,001 code units', () => {
    const input = 'a'.repeat(cap + 1);
    const marker = markerFor(input.length);
    const result = boundMessage(input);
    expect(result.length).toBe(cap);
    expect(result.endsWith(marker)).toBe(true);
    expect(result).toBe(input.slice(0, cap - marker.length) + marker);
  });

  it('bounds long messages with their original prefix and length marker', () => {
    fc.assert(
      fc.property(longText, (input) => {
        const result = boundMessage(input);
        const marker = markerFor(input.length);
        expect(result.length).toBeLessThanOrEqual(cap);
        expect(result.endsWith(marker)).toBe(true);
        expect(input.startsWith(result.slice(0, -marker.length))).toBe(true);
      }),
      { numRuns: 50, endOnFailure: true },
    );
  });

  it('returns the same bounded message when applied twice', () => {
    fc.assert(
      fc.property(longText, (input) => {
        const result = boundMessage(input);
        expect(boundMessage(result)).toBe(result);
      }),
      { numRuns: 50, endOnFailure: true },
    );
  });

  it('preserves well-formed UTF-16 when truncating a well-formed message', () => {
    fc.assert(
      fc.property(
        longText.map((text) => text.toWellFormed()),
        (input) => {
          expect(boundMessage(input).isWellFormed()).toBe(true);
        },
      ),
      { numRuns: 50, endOnFailure: true },
    );
  });

  it.each([
    { label: 'drops a cut-off 0xd800', unit: 0xd800, retained: '', expectedLength: 9_999 },
    { label: 'drops a cut-off 0xdbff', unit: 0xdbff, retained: '', expectedLength: 9_999 },
    { label: 'keeps a cut-off 0xd7ff', unit: 0xd7ff, retained: '\uD7FF', expectedLength: 10_000 },
    { label: 'keeps a cut-off 0xdc00', unit: 0xdc00, retained: '\uDC00', expectedLength: 10_000 },
  ])('$label', ({ unit, retained, expectedLength }) => {
    const length = cap + 1;
    const marker = markerFor(length);
    const cut = cap - marker.length;
    const prefix = 'a'.repeat(cut - 1);
    const input = prefix + String.fromCharCode(unit) + 'a'.repeat(length - cut);
    expect(input.length).toBe(10_001);

    const result = boundMessage(input);
    expect(result.length).toBe(expectedLength);
    expect(result).toBe(prefix + retained + marker);
  });

  it('drops the high surrogate when the cut splits a surrogate pair', () => {
    const length = cap + 1;
    const marker = markerFor(length);
    const prefix = 'a'.repeat(cap - marker.length - 1);
    const input = (prefix + '\u{1F600}').padEnd(length, 'b');
    const result = boundMessage(input);
    expect(result.length).toBe(cap - 1);
    expect(result).toBe(prefix + marker);
    expect(result.isWellFormed()).toBe(true);
  });

  it.each([
    ['NUL characters', '\u0000'],
    ['double quotes', '"'],
  ])('bounds the JSON representation of 30,000 %s to 60,002 characters', (_label, unit) => {
    const result = boundMessage(unit.repeat(30_000));
    expect(result.length).toBeLessThanOrEqual(cap);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(60_002);
  });

  it('fits a six-digit original length in the marker within 10,000 code units', () => {
    const result = boundMessage('a'.repeat(100_000));
    expect(result.length).toBe(cap);
    expect(result.endsWith(' ... [truncated from 100000 characters]')).toBe(true);
  });
});
