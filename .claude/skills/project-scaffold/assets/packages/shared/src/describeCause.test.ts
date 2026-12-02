import { constants } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { describeCause } from './describeCause.ts';
import { anyCause } from './test-support/index.ts';

describe('describeCause', () => {
  it('returns a string without throwing for every cause in anyCause', () => {
    fc.assert(
      fc.property(anyCause, (cause) => {
        expect(typeof describeCause(cause)).toBe('string');
      }),
    );
  });

  it('preserves every input string', () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        expect(describeCause(value)).toBe(value);
      }),
    );
  });

  it('preserves the empty string', () => {
    expect(describeCause('')).toBe('');
  });

  it('preserves a multi-line string', () => {
    expect(describeCause('first\nsecond')).toBe('first\nsecond');
  });

  it('returns non-Error symbol when the formatted symbol exceeds the string limit', () => {
    const cause = Symbol('a'.repeat(constants.MAX_STRING_LENGTH));
    expect(describeCause(cause) === 'non-Error symbol').toBe(true);
  });

  it('describes a symbol in full when its formatted length equals the string limit', () => {
    const cause = Symbol('a'.repeat(constants.MAX_STRING_LENGTH - 8));
    const description = describeCause(cause);
    expect(description.length).toBe(constants.MAX_STRING_LENGTH);
    expect(description.startsWith('Symbol(a')).toBe(true);
    expect(description.endsWith('a)')).toBe(true);
  });

  it('returns non-Error object when the formatted name and message exceed the string limit', () => {
    const field = 'a'.repeat(constants.MAX_STRING_LENGTH - 1);
    expect(describeCause({ name: field, message: field }) === 'non-Error object').toBe(true);
  });

  it('returns non-Error object when the message getter throws', () => {
    const cause = {
      get message() {
        return BigInt('message read');
      },
    };
    expect(describeCause(cause)).toBe('non-Error object');
  });

  it('returns non-Error object when a string message is followed by a throwing name getter', () => {
    const cause = {
      message: 'boom',
      get name() {
        return BigInt('name read');
      },
    };
    expect(describeCause(cause)).toBe('non-Error object');
  });

  it('returns non-Error object when a proxy get trap throws', () => {
    const cause = new Proxy({}, { get: () => BigInt('proxy read') });
    expect(describeCause(cause)).toBe('non-Error object');
  });

  it('returns non-Error object for a revoked proxy over an object', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(describeCause(proxy)).toBe('non-Error object');
  });

  it('returns non-Error function for a revoked proxy over a function', () => {
    const { proxy, revoke } = Proxy.revocable(() => undefined, {});
    revoke();
    expect(describeCause(proxy)).toBe('non-Error function');
  });

  it('matches Error.prototype.toString for a non-empty name and any message', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string(), (name, message) => {
        const cause = Object.freeze({ name, message });
        expect(describeCause(cause)).toBe(Error.prototype.toString.call(cause));
      }),
    );
  });

  const callable = { task: (): undefined => undefined };
  const nullValue = Reflect.getPrototypeOf(Object.prototype);
  it.each([
    ['an Error with a message', new Error('boom'), 'Error: boom'],
    ['a TypeError with an empty message', new TypeError(), 'TypeError'],
    ['an object with only a message', { message: 'x' }, 'x'],
    ['an object with an empty name', { name: '', message: 'x' }, 'x'],
    ['an object with a non-string name', { name: 42, message: 'x' }, 'x'],
    ['a function with a message', Object.assign(callable.task, { message: 'x' }), 'task: x'],
    ['an object without a message', {}, 'non-Error object'],
    ['a null-prototype object', Object.create(nullValue), 'non-Error object'],
    ['an arrow function without a message', (): undefined => undefined, 'non-Error function'],
    ['an object with a numeric message', { message: 42 }, 'non-Error object'],
    ['null', nullValue, 'null'],
    ['undefined', undefined, 'undefined'],
    ['a bigint', 1n, '1'],
    ['NaN', NaN, 'NaN'],
    ['negative zero', -0, '0'],
    ['true', true, 'true'],
    ['a symbol with a description', Symbol('x'), 'Symbol(x)'],
  ] as const)('returns the expected description for %s', (_label, cause, expected) => {
    expect(describeCause(cause)).toBe(expected);
  });

  it('describes a cyclic object without a message as a non-Error object', () => {
    const cause = {};
    Object.assign(cause, { self: cause });
    expect(describeCause(cause)).toBe('non-Error object');
  });

  it('describes an object without invoking any of its conversion methods', () => {
    const convert = vi.fn(() => BigInt('conversion attempted'));
    const cause = {
      toString: convert,
      valueOf: convert,
      toJSON: convert,
      [Symbol.toPrimitive]: convert,
    };
    expect(describeCause(cause)).toBe('non-Error object');
    expect(convert).not.toHaveBeenCalled();
  });

  it('leaves the name getter unread when the message is a number', () => {
    const readName = vi.fn(() => 'TypeError');
    const cause = Object.defineProperty({ message: 42 }, 'name', { get: readName });
    expect(describeCause(cause)).toBe('non-Error object');
    expect(readName).not.toHaveBeenCalled();
  });

  it('leaves the name getter unread for every non-string message', () => {
    const nonStringMessage = fc.anything().filter((value) => typeof value !== 'string');
    fc.assert(
      fc.property(nonStringMessage, (message) => {
        const readName = vi.fn(() => 'TypeError');
        const cause = Object.defineProperty({ message }, 'name', { get: readName });
        expect(describeCause(cause)).toBe('non-Error object');
        expect(readName).not.toHaveBeenCalled();
      }),
    );
  });

  it('reads inherited name and message properties at most once each', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.string(), (name, message) => {
        const readName = vi.fn(() => name);
        const readMessage = vi.fn(() => message);
        const prototype = Object.defineProperties(
          {},
          { name: { get: readName }, message: { get: readMessage } },
        );
        expect(describeCause(Object.create(prototype))).toBe(
          Error.prototype.toString.call({ name, message }),
        );
        expect(readName).toHaveBeenCalledTimes(1);
        expect(readMessage).toHaveBeenCalledTimes(1);
      }),
    );
  });
});
