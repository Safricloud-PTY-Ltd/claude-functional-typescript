import fc from 'fast-check';

const fixtureLabel = (name: string) => ({ [fc.toStringMethod]: () => name });

const unreadableMessage = {
  ...fixtureLabel('unreadableMessage'),
  get message() {
    return BigInt('not a number');
  },
};
const unreadableName = {
  ...fixtureLabel('unreadableName'),
  message: 'm',
  get name() {
    return BigInt('not a number');
  },
};
const unreadableProxy = new Proxy(fixtureLabel('unreadableProxy'), {
  get: (target, key): unknown =>
    key === fc.toStringMethod ? Reflect.get(target, key) : BigInt('not a number'),
});
const revokedProxies = [
  fixtureLabel('revokedObjectProxy'),
  Object.assign(() => undefined, fixtureLabel('revokedFunctionProxy')),
].map((target) => {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return new Proxy(target, {
    get: (liveTarget, key): unknown =>
      Reflect.get(key === fc.toStringMethod ? liveTarget : proxy, key),
  });
});

/**
 * Generates representative thrown or rejected values for properties shared by
 * `describeCause` and `toUnexpected`. It is shared, so those suites can't drift apart in what
 * they cover. It never draws a symbol or an `Error` instance, top-level or nested: none in
 * 100,000 draws at seed 42. Named cases in those suites cover symbols and `Error` instances.
 *
 * Draws from two pools:
 * - `fc.anything` with null-prototype objects, bigints, boxed values, maps, sets, typed
 *   arrays, sparse arrays and object strings enabled;
 * - hostile causes, each with a property read that throws: an object whose `message` getter
 *   throws; an object whose `message` reads as the string `"m"` and whose `name` getter
 *   throws; a proxy whose `get` trap throws; and, over a live object and over a live
 *   function, a proxy whose `get` trap reads the same key from a revoked proxy, so every
 *   read throws the revoked proxy's `TypeError`.
 *
 * @remarks Test support only; production code never imports it. The hostile fixtures keep
 *   no per-read state: each read gives the same value or throws the same kind of error
 *   every time, so successive draws can reuse them. fast-check runs an `in` check on every
 *   value it generates, and proxy invariants consult the target. A bare revoked proxy throws
 *   on both, so it can't be a generated value. Each suite tests bare revoked proxies as named
 *   cases. Each hostile fixture carries an own `fc.toStringMethod` that returns its name, and
 *   the proxies' `get` traps let that one key through, so when a property fails, `fc.assert`
 *   prints the counterexample, seed and path instead of throwing the fixture's own error.
 *   Every other read behaves as described above.
 */
export const anyCause: fc.Arbitrary<unknown> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.anything({
      withNullPrototype: true,
      withBigInt: true,
      withBoxedValues: true,
      withMap: true,
      withSet: true,
      withTypedArray: true,
      withSparseArray: true,
      withObjectString: true,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.constantFrom(
      unreadableMessage,
      unreadableName,
      unreadableProxy,
      ...revokedProxies,
    ),
  },
);
