import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { fromThrowable } from 'neverthrow';
import { stub, toUnexpected } from './index.ts';

// The module's acceptance test: from its own module it imports nothing but the barrel.
describe('shared barrel', () => {
  it('exports toUnexpected, which preserves the Error and serialises its kind and message', () => {
    fc.assert(
      fc.property(fc.anything(), (detail) => {
        const cause = new Error('boom', { cause: detail });
        const error = toUnexpected(cause);
        expect(Object.isFrozen(error)).toBe(true);
        expect(Object.keys(error).toSorted()).toEqual(['cause', 'kind', 'message']);
        expect(error.kind).toBe('Unexpected');
        expect(error.cause).toBe(cause);
        expect(error.message).toBe('Error: boom');
        expect(JSON.stringify(error)).toBe('{"kind":"Unexpected","message":"Error: boom"}');
      }),
    );
  });

  it('bounds an oversized message and retains the full string cause', () => {
    const cause = 'a'.repeat(20000);
    const error = toUnexpected(cause);
    expect(error.message.length).toBe(10000);
    expect(error.message.endsWith(' ... [truncated from 20000 characters]')).toBe(true);
    expect(error.cause === cause).toBe(true);
  });

  it('maps a thrown revoked proxy into an Err that retains the proxy', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const signal = AbortSignal.abort(proxy);
    const result = fromThrowable(() => {
      signal.throwIfAborted();
    }, toUnexpected)();
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.cause === proxy).toBe(true);
      expect(result.error.message).toBe('non-Error object');
    }
  });

  it('exports stub, which throws an Error whose cause is NotImplemented naming the contract', () => {
    const result = fromThrowable(stub)('lineTotal', 1, 2);
    const error = result.isErr() ? result.error : undefined;
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof Error ? error.message : '').toBe('NotImplemented: lineTotal');
    expect(error instanceof Error ? error.cause : undefined).toEqual({
      kind: 'NotImplemented',
      name: 'lineTotal',
    });
    expect(Object.isFrozen(error instanceof Error ? error.cause : undefined)).toBe(true);
  });
});
