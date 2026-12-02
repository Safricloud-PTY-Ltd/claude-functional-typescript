import { constants } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { toUnexpected } from './errors.ts';

describe('toUnexpected', () => {
  it('bounds the boundary symbol so its JSON serialises', () => {
    const cause = Symbol('a'.repeat(constants.MAX_STRING_LENGTH - 8));
    const error = toUnexpected(cause);
    const marker = ` ... [truncated from ${constants.MAX_STRING_LENGTH} characters]`;
    expect(error.message.length).toBe(10_000);
    expect(error.message.endsWith(marker)).toBe(true);
    expect(error.cause === cause).toBe(true);

    const json = JSON.stringify(error);
    expect(json.length).toBe(10_034);
    expect(json.startsWith('{"kind":"Unexpected","message":"Symbol(aaa')).toBe(true);
  });
});
