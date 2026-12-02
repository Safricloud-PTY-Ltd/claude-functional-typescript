import { constants } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { fromThrowable, type Result, ResultAsync } from 'neverthrow';
import { describeCause } from './describeCause.ts';
import { toUnexpected, type Unexpected } from './errors.ts';
import { anyCause } from './test-support/index.ts';

const hostileCases = [
  [
    'a throwing message getter',
    () => ({
      get message() {
        return BigInt('not a number');
      },
    }),
  ],
  [
    'a revoked proxy',
    () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    },
  ],
  [
    'a symbol with a maximum-length description',
    () => Symbol('a'.repeat(constants.MAX_STRING_LENGTH)),
  ],
] as const;

const expectHostileErr = (result: Result<unknown, Unexpected>, cause: object | symbol): void => {
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.cause).toBe(cause);
    const message = `non-Error ${typeof cause}`;
    expect(result.error.message === message).toBe(true);
    expect(JSON.stringify(result.error)).toBe(JSON.stringify({ kind: 'Unexpected', message }));
  }
};

describe('toUnexpected', () => {
  it('freezes the wrapper for every cause', () => {
    fc.assert(fc.property(anyCause, (cause) => Object.isFrozen(toUnexpected(cause))));
  });

  it('exposes exactly the kind, described message and original cause as enumerable keys', () => {
    fc.assert(
      fc.property(anyCause, (cause) => {
        const error = toUnexpected(cause);
        expect(Object.keys(error).toSorted()).toEqual(['cause', 'kind', 'message']);
        expect(error.kind).toBe('Unexpected');
        expect(Object.is(error.cause, cause)).toBe(true);
        expect(error.message).toBe(describeCause(cause));
      }),
    );
  });

  it('serialises every cause to exactly the kind and described message', () => {
    fc.assert(
      fc.property(anyCause, (cause) => {
        const error = toUnexpected(cause);
        expect(JSON.stringify(error)).toBe(
          JSON.stringify({ kind: 'Unexpected', message: error.message }),
        );
      }),
    );
  });

  it('serialises the message captured at wrapping, reading a changing getter once', () => {
    const getMessage = vi.fn((): string => String(getMessage.mock.calls.length));
    const cause = Object.defineProperty({}, 'message', { get: getMessage });
    const error = toUnexpected(cause);
    expect(getMessage).toHaveBeenCalledTimes(1);
    const expected = '{"kind":"Unexpected","message":"1"}';
    expect(JSON.stringify(error)).toBe(expected);
    expect(JSON.stringify(error)).toBe(expected);
    expect(error.message).toBe('1');
    expect(getMessage).toHaveBeenCalledTimes(1);
  });

  it('defines toJSON as a non-enumerable, non-writable own method', () => {
    fc.assert(
      fc.property(anyCause, (cause) => {
        expect(Object.getOwnPropertyDescriptor(toUnexpected(cause), 'toJSON')).toMatchObject({
          enumerable: false,
          writable: false,
          value: expect.any(Function),
        });
      }),
    );
  });

  it('freezes and serialises a wrapper around a bigint cause', () => {
    const error = toUnexpected(1n);
    expect(Object.isFrozen(error)).toBe(true);
    expect(JSON.stringify(error)).toBe('{"kind":"Unexpected","message":"1"}');
  });

  it('freezes and serialises a wrapper around a cyclic cause', () => {
    const cause = {};
    Object.assign(cause, { self: cause });
    const error = toUnexpected(cause);
    expect(Object.isFrozen(error)).toBe(true);
    expect(JSON.stringify(error)).toBe('{"kind":"Unexpected","message":"non-Error object"}');
  });

  it.each([
    ['an Error', new Error('boom'), 'Error: boom'],
    ['undefined', undefined, 'undefined'],
    ['a symbol', Symbol('x'), 'Symbol(x)'],
    ['a null-prototype object', Object.groupBy([], () => ''), 'non-Error object'],
  ] as const)('serialises %s with its described message', (_label, cause, message) => {
    expect(JSON.stringify(toUnexpected(cause))).toBe(
      JSON.stringify({ kind: 'Unexpected', message }),
    );
  });

  it('leaves the caller’s object unfrozen and unchanged', () => {
    const cause = { message: 'original' };
    toUnexpected(cause);
    expect(Object.isFrozen(cause)).toBe(false);
    expect(cause).toStrictEqual({ message: 'original' });
  });

  it('distinguishes different causes with the same message in deep equality', () => {
    const first = toUnexpected({ message: 'boom', id: 1 });
    const second = toUnexpected({ message: 'boom', id: 2 });
    expect(first.message).toBe(second.message);
    expect(first).not.toEqual(second);
  });

  it('maps a thrown Error into an Err with its message and original cause', () => {
    const cause = new Error('boom');
    const signal = AbortSignal.abort(cause);
    const result = fromThrowable(() => {
      signal.throwIfAborted();
    }, toUnexpected)();
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.kind).toBe('Unexpected');
      expect(result.error.message).toBe('Error: boom');
      expect(result.error.cause).toBe(cause);
    }
  });

  it('maps a rejected promise into an Err with its message and original cause', async () => {
    const cause = new Error('rejected');
    const result = await ResultAsync.fromPromise(Promise.reject(cause), toUnexpected);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.kind).toBe('Unexpected');
      expect(result.error.message).toBe('Error: rejected');
      expect(result.error.cause).toBe(cause);
    }
  });

  it.each(hostileCases)('returns an Err when a function throws %s', (_label, makeCause) => {
    const cause = makeCause();
    const signal = AbortSignal.abort(cause);
    const result = fromThrowable(() => {
      signal.throwIfAborted();
    }, toUnexpected)();
    expectHostileErr(result, cause);
  });

  it.each(hostileCases)('maps a rejection carrying %s into an Err', async (_label, makeCause) => {
    const cause = makeCause();
    const signal = AbortSignal.abort(cause);
    const rejected = Promise.resolve().then(() => {
      signal.throwIfAborted();
    });
    expectHostileErr(await ResultAsync.fromPromise(rejected, toUnexpected), cause);
  });
});
