import { constants } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { boundMessage } from './boundMessage.ts';

describe('boundMessage', () => {
  it('bounds a maximum-length string to 10,000 code units with a nine-digit marker', () => {
    const input = 'a'.repeat(constants.MAX_STRING_LENGTH);
    const result = boundMessage(input);
    const marker = ` ... [truncated from ${constants.MAX_STRING_LENGTH} characters]`;
    expect(result.length).toBe(10_000);
    expect(result.endsWith(marker)).toBe(true);
  });
});
