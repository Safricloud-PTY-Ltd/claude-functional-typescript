import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { boundMessage } from './boundMessage.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const bytesPerMiB = 1024 * 1024;
const parentLength = 24 * bytesPerMiB;

const collectedHeapUsed = (): number => {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
};

const measureRetention = (makeResult: () => string) => {
  const baseline = collectedHeapUsed();
  const results = Array.from({ length: 3 }, makeResult);
  const retainedMiB = (collectedHeapUsed() - baseline) / bytesPerMiB;
  return { results, retainedMiB };
};

const expectBelowLimit = (retainedMiB: number): void => {
  expect(retainedMiB, `retained ${retainedMiB.toFixed(2)} MiB`).toBeLessThan(4);
};

describe('boundMessage', () => {
  it('keeps no 24 MiB parent alive through a bounded long message', () => {
    const { results, retainedMiB } = measureRetention(() => boundMessage('x'.repeat(parentLength)));
    expect(results.every((result) => result.length === 10_000)).toBe(true);
    expectBelowLimit(retainedMiB);
  });

  it('keeps no 24 MiB parent alive through a short message that was a slice', () => {
    const { results, retainedMiB } = measureRetention(() =>
      boundMessage('x'.repeat(parentLength).slice(0, 100)),
    );
    expect(results.every((result) => result.length === 100)).toBe(true);
    expect(results.every((result) => result === 'x'.repeat(100))).toBe(true);
    expectBelowLimit(retainedMiB);
  });
});
