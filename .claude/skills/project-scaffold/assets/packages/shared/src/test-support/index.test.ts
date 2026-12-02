import fc from 'fast-check';
import { fromThrowable } from 'neverthrow';
import { describe, expect, it } from 'vitest';
import { anyCause } from './index.ts';

const readMessage = (value: object) =>
  fromThrowable(
    (): unknown => Reflect.get(value, 'message'),
    (error) => error,
  )();

const hasUnreadableMessage = (value: object) => readMessage(value).isErr();

const matchesMessageFailure = (
  value: unknown,
  matchesDescriptor: (descriptor: PropertyDescriptor | undefined) => boolean,
  errorType: ErrorConstructor,
) => {
  if (!value || typeof value !== 'object') return false;
  const descriptor = fromThrowable(() => Object.getOwnPropertyDescriptor(value, 'message'))();
  if (descriptor.isErr() || !matchesDescriptor(descriptor.value)) return false;
  const message = readMessage(value);
  return message.isErr() && message.error instanceof errorType;
};

describe('anyCause', () => {
  const sample = fc.sample(anyCause, { numRuns: 2000, seed: 42 });

  it('formats every drawn cause without throwing', () => {
    expect(sample.every((value) => fromThrowable(() => fc.stringify(value))().isOk())).toBe(true);
  });

  it('reports a failing property over anyCause with its seed and path', () => {
    const property = fc.property(anyCause, (value) =>
      value && (typeof value === 'object' || typeof value === 'function')
        ? !hasUnreadableMessage(value)
        : true,
    );
    const result = fromThrowable(
      () => {
        fc.assert(property, { seed: 42 });
      },
      (error) => error,
    )();
    expect(result.isErr()).toBe(true);
    const error = result._unsafeUnwrapErr();
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SyntaxError);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error).toHaveProperty('message', expect.stringContaining('Property failed'));
    expect(error).toHaveProperty('message', expect.stringContaining('seed: 42'));
    expect(error).toHaveProperty('message', expect.stringContaining('path:'));
  });

  it('draws a bigint', () => {
    expect(sample.some((value) => typeof value === 'bigint')).toBe(true);
  });

  it('draws a null-prototype object', () => {
    expect(
      sample.some((value) =>
        fromThrowable(
          () =>
            typeof value === 'object' &&
            Object.getPrototypeOf(value) === Object.getPrototypeOf(Object.prototype),
        )().unwrapOr(false),
      ),
    ).toBe(true);
  });

  it('draws a Map', () => {
    expect(
      sample.some((value) => fromThrowable(() => value instanceof Map)().unwrapOr(false)),
    ).toBe(true);
  });

  it('draws a Set', () => {
    expect(
      sample.some((value) => fromThrowable(() => value instanceof Set)().unwrapOr(false)),
    ).toBe(true);
  });

  it('draws a typed array', () => {
    expect(sample.some((value) => ArrayBuffer.isView(value))).toBe(true);
  });

  it('draws a string', () => {
    expect(sample.some((value) => typeof value === 'string')).toBe(true);
  });

  it('draws a hostile cause whose message read throws', () => {
    expect(
      sample.some(
        (value) =>
          value &&
          (typeof value === 'object' || typeof value === 'function') &&
          hasUnreadableMessage(value),
      ),
    ).toBe(true);
  });

  it("draws a callable proxy whose message read raises the revoked proxy's TypeError", () => {
    expect(
      sample.some((value) => {
        if (typeof value !== 'function') return false;
        const message = readMessage(value);
        return message.isErr() && message.error instanceof TypeError;
      }),
    ).toBe(true);
  });

  it('draws a cause with a readable message whose name read throws', () => {
    expect(
      sample.some((value) => {
        if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
        const message = fromThrowable((): unknown => Reflect.get(value, 'message'))();
        return (
          message.isOk() &&
          typeof message.value === 'string' &&
          fromThrowable((): unknown => Reflect.get(value, 'name'))().isErr()
        );
      }),
    ).toBe(true);
  });

  it('draws an object with an own message getter that throws', () => {
    expect(
      sample.some((value) =>
        matchesMessageFailure(
          value,
          (descriptor) => typeof descriptor?.get === 'function',
          SyntaxError,
        ),
      ),
    ).toBe(true);
  });

  it('draws a proxy whose get trap throws', () => {
    expect(
      sample.some((value) =>
        matchesMessageFailure(value, (descriptor) => descriptor === undefined, SyntaxError),
      ),
    ).toBe(true);
  });

  it('draws an object proxy whose reads hit a revoked proxy', () => {
    expect(
      sample.some((value) =>
        matchesMessageFailure(value, (descriptor) => descriptor === undefined, TypeError),
      ),
    ).toBe(true);
  });

  it('draws a boxed number, string or boolean', () => {
    expect(
      sample.some((value) =>
        fromThrowable(
          () => value instanceof Number || value instanceof String || value instanceof Boolean,
        )().unwrapOr(false),
      ),
    ).toBe(true);
  });

  it('draws a sparse array with a missing own index', () => {
    expect(
      sample.some((value) =>
        fromThrowable(
          () =>
            Array.isArray(value) && Array.from(value.keys()).some((i) => !Object.hasOwn(value, i)),
        )().unwrapOr(false),
      ),
    ).toBe(true);
  });

  it('draws a string encoding a non-empty JSON object or array', () => {
    // Top-level object strings are rare among eight competing shapes: 8 in 10,000 at seed 42.
    const objectStringSample = fc.sample(anyCause, { numRuns: 10000, seed: 42 });
    expect(
      objectStringSample.some((value) => {
        if (typeof value !== 'string') return false;
        const parsed = fromThrowable(() => JSON.parse(value) as unknown)();
        return (
          parsed.isOk() &&
          !!parsed.value &&
          typeof parsed.value === 'object' &&
          Object.keys(parsed.value).length > 0
        );
      }),
    ).toBe(true);
  });
});
