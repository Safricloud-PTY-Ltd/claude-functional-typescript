---
name: code-standards
description: The coding standards for this repository — functional TypeScript, one concept per file, contracts before code, Result types instead of exceptions, functional core / imperative shell, the directory and import rules, the JSDoc contract format, and the test conventions. Use this whenever you write, plan, review, test, or implement any TypeScript in this repo, including contracts, stubs, barrels, tests, refactors, and one-line fixes. If you are about to create or edit a .ts file and have not read this, read it first.
---

# Code standards

Code in this repo is written by several agents working in parallel from contracts the
architect wrote first. The rules below exist so that files written by different agents,
without talking to each other, still compose into one coherent codebase — and so that
every rule that can be checked by a tool is checked by a tool (tsc, eslint, dependency-cruiser,
knip, vitest). Where a rule says "enforced", a hook or CI will reject the violation; don't
argue with it, report it to the architect if you think it's wrong.

## Layout

The repo is a pnpm workspace. Each package is `packages/<name>/`, with its own
`package.json` and `src/`. Every directory under a package's `src/` is a module, and a
module's `index.ts` is its only door. Modules nest: a domain is a module that contains
modules, which may contain modules, down to five directories below `src/` (enforced).
Packages reach each other only through `packages/shared`, by its barrel (enforced).

```
packages/
  shared/                    package: primitives any other package may use — Brand, stub(), Unexpected
    package.json             exports src/index.ts; imported everywhere else as #shared
    src/index.ts
  app/                       package: the application; a second deployable is a package beside it
    package.json             imports: #shared, and #<domain> → src/<domain>/index.ts
    src/
      <domain>/              module: one business area — orders, billing, auth, ...
        index.ts             the domain's public API. Re-exports only. Architect-owned.
        types.ts             domain types, error unions, zod schemas, ports (Deps)
        core/                module: the functional core — pure functions only
          <concept>/         module: pricing/, validation/, ... nesting as deep as the concept needs
            index.ts         what the concept exposes; hides representation and helpers
            index.test.ts    black-box test through the barrel: what a replacement must pass
            <fn>.ts          one primary export, named after the file
            <fn>.test.ts     its contract tests, colocated
        shell/               module: the imperative shell — I/O behind ports
          <adapter>/         module per external thing: db/, http/, clock/, mail/
            index.ts         exports the real adapter and its in-memory fake
            fake.ts          the fake; same port, no I/O; used by every test that needs the port
        ui/                  module: React components and hooks, in a browser package only (below)
        test-support/        module: the domain's shared test builders; test code (see Tests)
      app/                   composition root: parses env, builds Deps, wires shell into core
```

- A file is named after its primary export: `lineTotal.ts` exports `lineTotal`.
  `camelCase.ts` for functions, `PascalCase.ts` never (no classes). A React component is the
  one `PascalCase.tsx` (see A browser package).
- One primary export per core file. A private helper may live in the same file when the
  architect puts it there; it is still a contract, with JSDoc and a `@stub` marker.
- New files and new directories are architect decisions. Implementors and test-writers
  don't create them (enforced); they report what they need.
- Tests live beside the code they cover. Type-level tests use `<fn>.test-d.ts`. The toolchain
  and the hooks accept `.test.tsx` and `.test-d.tsx` as well; rendering JSX in one needs the
  project's own `jsx` setting in `tsconfig.json`, which the scaffold doesn't choose (see A
  browser package).

## Modules

A module is a boundary with something behind it. It earns its directory by hiding one of
three things; a directory that hides none of them is a file, not a module.

- **A representation.** The module exports an opaque branded type and the functions that
  make, read, and combine it; callers never see the shape. `Money` is a `Brand<number, 'Money'>`
  today and could be `bigint` tomorrow without a caller changing. Transparent records are for
  boundary DTOs and for types whose shape _is_ the contract, never for a module's own data.
- **A dependency.** Third-party packages and node builtins are imported only inside `shell/`
  adapter modules; `core/` may import `neverthrow` and `#shared` and nothing else from
  outside its package's `src/`, type-only imports included (enforced). Swapping drizzle, the
  HTTP client, or the mailer is one module's diff. The rule sees core's own imports, not
  theirs: a zod schema core took from `types.ts` would still run zod in core, so core takes
  types and constructors from there, never a schema. React is imported by a browser package's
  `ui/` modules too (see A browser package).
- **A choice of implementation.** A port with a real adapter and an in-memory fake, or an
  algorithm with a plausible alternative. The fake is mandatory for every port: writing it is
  what proves the port doesn't leak the real implementation, and tests use it instead of mocks.

The architect's test for a proposed module: _if this were swapped for another
implementation, what would change on the other side?_ If nothing, there is no boundary to
draw.

- The barrel is the contract. It is written first, as a contract like any function, and it
  contains only re-exports (enforced). What the barrel doesn't export doesn't exist outside.
  A type the module owns, an opaque brand included, is declared in a file of its own and
  re-exported, never declared in the barrel.
- Ports are function types declared by the consumer, in the domain's `types.ts`, never by
  the adapter. The adapter module exports `<name>` (real) and `fake<Name>` (fake) satisfying
  the same type.
- Every module has an `index.test.ts` that imports only from `./index.ts`. It is the
  acceptance suite a replacement would have to pass, and it may not know anything the barrel
  doesn't say.
- Reach: from outside a module, only its `index.ts` (enforced at every depth). Inside a
  module, files import each other relatively, and a nested module may import from its
  ancestors' files, because it is inside them. Sibling modules reach each other only through
  their barrels.

## Imports

- Inside a module: relative paths with the extension, `./lineTotal.ts`, `../types.ts`. The
  extension is not optional: Node runs the source directly and needs it.
- Into another module: its `index.ts` and nothing deeper (enforced at every depth). For a
  top-level module use the subpath alias — `import { lineTotal } from '#orders'`;
  `#<name>` resolves to the package's own `src/<name>/index.ts` and to nothing else.
  `packages/shared` maps no `#*`, so its top-level modules reach each other relatively,
  through the barrel (`../math/index.ts`). Until a package imports through both `#shared` and
  `#<domain>`, `knip.json` switches off knip's `subpaths` check for its `package.json`; the
  change that adds the second of those imports removes the switch, because knip won't say
  it's no longer needed.
- `packages/shared` is imported as `#shared` from any package, and resolves to its barrel.
  It imports nothing from the workspace. No package imports another package except
  `shared` (enforced).
- A module never imports its own barrel (enforced). Barrels import nothing from outside
  their own directory (enforced).
- `core/` never imports `shell/` or `app/`, nor reaches either at run time through another
  module's barrel (a type through a barrel is fine); `shell/` may import its domain's `core/`
  barrel; `app/` may import anything in its package; nothing outside a package's `src/app/`
  imports it (enforced).
- That run-time check is per module, not per export. So from `core/`, a domain whose barrel
  re-exports a `shell/` gives types only (`import type`): a function `core/` needs from it,
  even a pure one, comes in as a parameter wired by `app/`, or moves to `packages/shared`. An
  example like `import { lineTotal } from '#orders'` in core holds only while `orders` has no
  `shell/`. `process.getBuiltinModule('fs')` counts as an import of `fs`.
- `import type { ... }` for types. An import whose every name is a type is `import type`,
  never `import { type X }`, which still loads the module (and, for a barrel, all it
  re-exports). No default exports. No circular imports (all enforced).
- ESM only: no `require`, `createRequire` or `require.resolve` (enforced). To load a heavy
  module late, `await import('#name')` at a boundary that is already async (a command's
  dispatch) and pass the module into deps. A synchronous lazy load means the seam is in the
  wrong place. `createRequire` also loads a second copy outside the test runner's pipeline,
  which silently overwrites that file's coverage.

## Functions

- `export const name = (params): ReturnType => { ... }`. Every exported function has
  explicit parameter and return types; `isolatedDeclarations` makes this a compile error
  otherwise, which is intended: the signature is the contract.
- Up to three parameters. Beyond that, one options object with named fields.
- Inputs are read-only: `ReadonlyArray<T>`, `Readonly<T>`, `readonly` fields. Never
  mutate an argument or a captured value — build new values (`{ ...a, b }`, `toSorted`,
  `with`, `map`/`filter`/`reduce`).
- `const` only. No `let`, no `var`, no `class`, no `this`, no `enum`, no `namespace`, no
  parameter properties (`erasableSyntaxOnly` rejects the last three so Node can run the
  source directly).
- No boolean flag parameters. A flag means two functions.
- One level of abstraction per function. A function either orchestrates calls to other
  functions or does one piece of work itself, not both.
- Target under 40 lines per function and under 150 per file. The limits are lint rules;
  hitting them is a signal to extract, not to disable the rule.
- Naming: functions are verbs (`computeTotal`, `parseOrder`), predicates start with `is`/`has`,
  constructors start with `make`/`to`, types are nouns.
- Every named function is a contract the architect wrote. An implementor writes the body of
  the contract it holds and declares no functions of its own — no `const f = () =>`, no
  `function f`, no private helper, however small. Inline lambdas passed straight to `map`,
  `filter`, `reduce`, `toSorted`, `andThen` and the like are expressions, not functions, and
  are fine. A function you want to name is a NEEDS report to the architect, who reuses one
  that exists, generalises one that almost does, or writes a new stub.

## Types

- `type` over `interface`. Discriminated unions with a `kind` field over inheritance.
- IDs and other primitives that must not be mixed are branded:
  `type OrderId = string & { readonly __brand: 'OrderId' }` with a `toOrderId` constructor
  in the domain's `types.ts`.
- `as const` for literal tables; `satisfies` for typed config objects.
- No `any`. `unknown` only at the edge, immediately narrowed by a zod parse.
- No type assertions (`as T`) in core. The two allowed places: right after a zod parse in
  shell, and test fixtures.
- Absence is `T | undefined`, never `null`. Drizzle returns `null`; the shell converts it.

## Errors

Core never throws. A function that can fail returns `Result<T, E>` from `neverthrow`
(`ok`, `err`); async shell functions return `ResultAsync<T, E>`. Callers must handle the
Result (enforced by `eslint-plugin-neverthrow`).

- Error values are plain, frozen, serialisable objects with a `kind` discriminant:
  `type InvalidDiscount = { readonly kind: 'InvalidDiscount'; readonly discount: number }`.
  Each domain declares its error union in `types.ts` and a small constructor per kind
  (`invalidDiscount(d)`), which returns it `Object.freeze`d, so error shapes are decided once.
- A function's error type names exactly the kinds it can produce, not the whole domain
  union. Wide error types hide which failures a caller must consider.
- The shell edge is the only place exceptions exist. Wrap them at the boundary with
  `ResultAsync.fromPromise(p, toUnexpected)` or `Result.fromThrowable(fn, toUnexpected)`;
  `Unexpected` (in `shared/`) is the kind for failures nobody planned for.
- `toUnexpected` takes any thrown value and never throws itself. It returns a frozen
  `{ kind: 'Unexpected', message, cause }`. `message` describes the cause without calling
  any of its conversion methods: `"Error: boom"` for `new Error('boom')`, `String(cause)` for
  a primitive, `"non-Error object"` for an object with no string `message`. It is cut to
  10,000 characters, ending `" ... [truncated from <n> characters]"` when longer. `cause` is
  the value itself, neither copied nor frozen. `JSON.stringify` gives `{"kind":"Unexpected",
  "message":…}`: the cause and its stack never reach a log line or a response by accident.
  Log the message; inspect the cause when debugging. Pass the value itself: its `toJSON` is
  not enumerable, so a spread copy (`{ ...error, requestId }`) loses it, and the copy's JSON
  carries the cause, with any fields the cause holds, or throws on a bigint or cyclic cause.
  To add context, wrap it: `{ requestId, error }`.
- No `try`/`catch` in core. No `throw` anywhere except `packages/shared/src/stub.ts` and
  shell adapters converting a foreign API.

## Contracts

The architect writes a contract for every function before any implementation exists. A
contract is the exported signature, its JSDoc, and a stub body. Contracts are the interface
between agents, so their format is fixed:

```ts
import type { Result } from 'neverthrow';
import { stub } from '#shared';
import type { LineItem, Minor, InvalidDiscount } from '../../types.ts';

/**
 * Computes the total of the line items after a fractional discount.
 *
 * @param items - Line items to total. May be empty, in which case the total is 0.
 * @param discount - Fraction to remove, in [0, 1]. 0 means no discount.
 * @returns The discounted total in minor units, rounded half-up.
 * @errors InvalidDiscount - when `discount` is outside [0, 1].
 * @remarks Pure. O(n) in `items`.
 */
export const lineTotal = (
  items: ReadonlyArray<LineItem>,
  discount: number,
): Result<Minor, InvalidDiscount> => {
  // @stub 2.3
  return stub('lineTotal', items, discount);
};
```

- The summary line says what the function computes, in one sentence.
- Every parameter gets `@param` with its constraints and edge cases (empty, zero, bounds).
- `@returns` describes the ok value. `@errors` lists one line per error kind with the
  condition that produces it. Types are never repeated in JSDoc; TypeScript has them.
- `@remarks` carries anything the implementor must know that the types don't say: purity,
  complexity, rounding, ordering guarantees.
- `// @stub <phase>.<item>` is the first line of the body and names the brief that will
  implement it. Under the orchestrator the marker carries the workstream too,
  `// @stub billing-2.3`, so parallel architects' items can't be confused. `stub()` throws `NotImplemented`; that is the only way a stub may fail. The
  contract's parameters are passed through so the unused-variable rule stays on for real code.
  The implementor deletes the marker line and the `stub` import when it implements the body.
  The marker is how hooks recognise a file that is open for implementation (enforced). While
  any `@stub` is left under `packages/`, `pnpm check` fails at its `no-stubs` step (it reads
  the marker as the write guard does), so a contract whose marker is still there can't merge
  (enforced). A `stub()` call whose marker was deleted is caught only by its tests.
- The implementor adds the imports its body needs, of functions and types that already
  exist, and lists each under Deviations in its report. It never changes the signature, the
  JSDoc or the tests, and adds no function: one that doesn't exist yet is a NEEDS. Anything
  else that needs to change is a report to the architect, not an edit.

## Shell and dependencies

- Effects are functions that take their dependencies first:
  `export const saveOrder = (deps: OrderDeps) => (order: Order): ResultAsync<OrderId, SaveFailed> => ...`.
  `OrderDeps` is a read-only object of function types declared in the domain's `types.ts`.
  This is the whole dependency-injection story; there is no container.
- Clock, randomness, environment, and network are deps, never module-level imports in
  domain code: `now: () => Date`, `randomId: () => string`.
- Data entering the system is parsed with zod at the shell (`schema.parse` or `safeParse`
  mapped into a Result). After that point the types are trusted; core does not re-validate.
- Drizzle is used only under `shell/db/`. Table schemas derive their zod schemas with
  `drizzle-zod`; a shape is declared once.
- `app/` parses the environment once (`process.env` in Node, `import.meta.env` under Vite)
  into a typed `Env` and builds every `Deps` object from it. Nothing else reads the
  environment.
- A port that must not throw (a log, a clock) takes its destination as a parameter, so the
  failure case can be tested at all. A log that writes straight to `process.stderr` can't be
  tested against `EPIPE`.

### Input that a user or a third party controls

Parsed is not the same as bounded. These held up review after review:

- **Tables keyed by an outside string use `Object.hasOwn`.** `table['constructor']` returns
  `Object`. Before calling a hit a bug, check whether the inherited value is observable.
- **Numbers that become an index, a length or a repeat count need a stated ceiling.**
  `Number.isSafeInteger` is a shape, not a bound: `2 ** 32` throws `RangeError` from a pure
  function, and `10 ** 7` silently builds 30 MB. Where no vendor limit exists, invent one,
  anchor it on measured data, and say so in the JSDoc.
- **Depth is measured, never caught.** Recursive walks over JSON overflow at about 1,000
  levels on Node, while `JSON.parse` handles far deeper. Count depth first with a bounded,
  non-recursive fold and refuse past a documented maximum. A caught stack overflow isn't a
  contract, because the stack left over depends on the caller.
- **`typeof x === 'object'` admits `null`.** It isn't a guard before `Object.entries(x)`.
- **A regex over input is checked for ambiguity at every boundary**, not just the first.
  Two adjacent classes that can match the same character make it exponential. Prefer a small
  scanner, or alternatives that can't overlap, and prove linearity with growing adversarial
  inputs, never one input. That proof is a perf test (`<base>.perf.test.ts`, see Tests).
- **Two functions that must agree on one rule share a named predicate**, not two guards.

## A browser package

The starter tree is Node. A web front end is a package beside `app` (`project-scaffold`,
Adding a package; what was measured is in its Versions, 2026-12-02), and React changes this:

- **Components and hooks live in a domain's `ui/` module**, beside `core/` and `shell/`.
  `ui/` may import React; `core/` never does, and neither `core/` nor `shell/` imports `ui/`,
  nor reaches it at run time through another domain's barrel (all enforced). A component decides nothing a pure function could: formatting and rules
  live in `core/`, and the component calls them. Effects reach it as deps in its props,
  built in `app/`. A component is named for what it renders, in `PascalCase.tsx`, which is
  how the rules of hooks know it; a hook is `use<Thing>.ts`. One per file.
- **A component returns `ReactElement` and takes a named props type**
  (`type GreetingProps = { readonly name: string }`). Lint accepts `ReactElement` as a return
  type and refuses `JSX.Element` as mutable. An inline props type makes jsdoc ask for a
  `@param props.<field>` line per field.
- **Its tests render in jsdom:** `environment: 'jsdom'` in the package's `vitest.config.ts`,
  and `jsdom` in its devDependencies.
- **Its configs:** `"jsx": "react-jsx"` and `"dom"` in `lib` in `tsconfig.json`, and the rules
  of hooks for its files in `eslint.config.js`, with `files` last so the preset can't widen
  it: `{ ...reactHooks.configs.flat.recommended, files: ['packages/web/src/**/*.{ts,tsx}'] }`.
- **One tsconfig covers every package, so each runtime's types reach the other's code.**
  `process.env.X` typechecks in browser code and fails there at run time; refuse the global
  for the package's files with `no-restricted-globals` (`{ name: 'process', message: … }`).
  Under Vite, `app/` reads `import.meta.env`, which typechecks only with `vite/client`'s types,
  and once referenced those reach the Node packages too, as the DOM's globals do. Nothing
  refuses `import.meta.env` or `document` in Node code yet; a tsconfig per runtime would.

## Tests

- One normal test file per contract (`<base>.test.ts(x)`), colocated, `describe(fnName)` at
  the top level. Beside it may sit a `<base>.test-d.ts` for its types (below) and a slow or
  perf sibling (see the suites below).
- One `index.test.ts` per module, importing only from `./index.ts`, exercising the barrel as
  a caller would. Ports are exercised through the module's fake, never a mock.
- Tests are written from the contract, not the implementation. The test-writer reads the
  signature and JSDoc and nothing else.
- Each `@param` edge case and each `@errors` kind gets at least one `it`. Assert on the
  Result: `expect(lineTotal([], 0)).toEqual(ok(0))`, `expect(r.isErr()).toBe(true)`.
- When the contract states an invariant (idempotent, order-independent, bounded, inverse of
  another function), add a `fast-check` property.
- Generic or conditional signatures get a `.test-d.ts` with `expectTypeOf`.
- Core tests use no mocks; pure functions don't need them. Shell tests pass fake deps as
  plain objects. Module mocking (`vi.mock`) is not used.
- A test's name states the behaviour: `it('returns InvalidDiscount when discount is above 1')`.
  Names like `works` or `handles edge case` are rejected in review.
- Shared test builders live in the domain's own `test-support/` module, not copied into each
  file. They drift into different signatures. `index.test.ts` keeps its own, since it imports
  only the barrel. `test-support/` is test code: lint applies the test rules to it (a fake
  may record its calls), coverage and Stryker leave it out, and production code may not
  import it (enforced).
- A test or builder under `core/` may import `vitest` and `fast-check` besides what core may,
  and nothing else (enforced). In a perf test that means the global `performance`, not
  `node:perf_hooks`.
- A fake replaces a dependency, never the thing under test. A fake server that implements
  the routes itself leaves the real server's routing untested.
- **Three suites, told apart by file name.** A test goes in the suite its pass depends on:
  - `<base>.test.ts(x)`, the normal suite: the result is the same on any machine at any load.
    A test that drives time through a fake clock or an injected sleep belongs here. It runs
    in `pnpm test`, and so in `pnpm check`, the pre-push hook and CI.
  - `<base>.slow.test.ts(x)`, the slow suite: the assertion is about behaviour, but the test
    waits on the real clock or is long by nature and needs a raised timeout (real sleeps and
    timers, thousands of records, a spawned process per test, hundreds of UI events).
    `pnpm test:slow` runs it; CI runs it inside `pnpm coverage`. Never `pnpm check` or
    pre-push.
  - `<base>.perf.test.ts(x)`, the perf suite: the assertion itself is about elapsed time or a
    growth rate ("under 50 ms", "linear in n"), so the result depends on the machine.
    `pnpm perf` runs it, by hand only: never check, pre-push or CI.

  All three sit beside the contract. No contract's file name ends in `.slow` or `.perf`;
  those suffixes name suites. Prefer a fake clock to a slow test where the contract
  allows one, and never raise a timeout to keep a test in the normal suite: a test that needs
  one is a slow test. Logic a slow test exercises also gets a normal test where the contract
  allows one (a fake clock, a smaller input): mutation testing runs the normal suite only.
- **A new or changed slow or perf test is run by file, red and then green**, with the
  command its brief names: `pnpm exec vitest run --mode slow <file>` (or `--mode perf`). The
  test-writer runs it against the stub, the implementor against the body, and the architect
  once more at phase verification. That is the whole of its place in the loop. The
  per-edit hook doesn't run it, a normal-mode `vitest run` or `vitest related` doesn't
  collect it, and nobody runs `pnpm perf` unasked. Moving a test into a suite is a move, not
  a verification.
- When a test moves to its slow or perf sibling, a helper both files need goes in the
  domain's `test-support/` module, as for any shared builder. If the helper reaches something
  the barrel doesn't export, copy it into the sibling rather than widen the barrel for a
  test. A constant or a few lines may simply be duplicated.
- **Property tests and their traps:**
  - Generate `fc.double` wherever a number comes from text; `fc.integer` can't see `5.5`.
  - Draw dangerous keys (`__proto__`, `constructor`, `prototype`) from an explicit pool when a
    value crosses a parse or copy. `fc.jsonValue()` produces `__proto__` about once in 100,000
    objects.
  - Never assert that a library's rebuilt output equals a generated input: zod drops a nested
    `__proto__`, and JSON can't carry `-0`. Assert acceptance and the real round trip.
  - A hostile fixture that fast-check generates (a throwing getter, a proxy whose trap
    throws) carries an own `fc.toStringMethod` that returns its name, and a proxy's trap lets
    that key through. Without it a failing `fc.assert` reports only the fixture's own error,
    with no seed, path or counterexample.
  - A revoked proxy can't be generated: it refuses every operation, its label and
    fast-check's own `in` check included, so a failing property over one ends in "Cannot
    perform 'has' on a proxy that has been revoked". Test a bare revoked proxy as a named
    case. To generate one, use a live proxy over a labelled target whose `get` forwards every
    other key to the revoked proxy, as `test-support/anyCause.ts` does: its reads still throw
    the revoked proxy's `TypeError`, and a failure still prints its seed and path.
- **Never hand a Vitest matcher a hostile or near-limit value.** When the assertion fails,
  the matcher formats the value, and the formatting throws instead: `expect(revoked).toBe(x)`
  failed with "Cannot perform 'has' on a proxy that has been revoked", not with the assertion.
  Compare first and assert the boolean: `expect(error.cause === cause).toBe(true)`.
- **A string near the engine's limit costs nothing until it is read.** `'a'.repeat(n)` is a
  rope; the first read flattens it (545 MB and 56 ms at the maximum length, on Node 24). A
  test that reads one goes in `<base>.slow.test.ts`.
- A guard test is built from the shape that breaks. A timing guard that only tried
  one-character names passed an exponential regex at 0.0 ms. A differential test reports
  its hit rate: one that matched 1 input in 250,000 "agreed" on everything.
- A race needs a test that reaches it: a fake clock that settles every sleep at once can't
  test cancellation mid-wait. Let the test decide what a sleep waits on.
- Timing bounds are set from a measurement under load, not idle. Measure the duration
  before blaming the subject of a timeout. A test that asserts a timing bound is a perf test.
- A falsification probe confirms that it changed the code (not just the file, or a
  comment), and a probe that stays green is read before it's trusted.

## JSDoc and comments

- Every export has JSDoc in the contract format above. Private helpers get a one-line
  summary if their name doesn't say it all.
- Comments explain why, never what. If a comment describes what the next line does, the
  line needs a better name instead.
- No commented-out code, no TODOs in committed code. Open work is a GitHub issue.

## Review checklist

Before reporting a file done, check it against this list; the architect will.

- [ ] File named after its primary export; one primary export; under 150 lines.
- [ ] Every export has explicit types and contract-format JSDoc; no `@stub` left behind.
- [ ] No `let`, `class`, `enum`, `any`, `null`, `throw`, `try`, mutation, or default export.
- [ ] No function declared by an implementor; every named function has a contract.
- [ ] Failure paths return `Result`/`ResultAsync` with a narrow, named error type.
- [ ] Core imports nothing from shell, app, ui, or node_modules (neverthrow and `#shared`
      aside, type-only imports included); other modules are reached only through their
      `index.ts`; module-owned data is opaque; a barrel declares nothing.
- [ ] Tests cover every `@param` edge case and every `@errors` kind; no mocks in core.
- [ ] `tsc --noEmit`, `eslint`, and the file's tests pass; nothing outside the brief was touched.
