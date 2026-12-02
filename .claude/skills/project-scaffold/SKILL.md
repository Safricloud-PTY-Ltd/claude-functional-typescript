---
name: project-scaffold
description: Sets up or repairs the toolchain that enforces this repo's code standards — TypeScript 6 config, ESLint with the functional/jsdoc/import/neverthrow rules, Prettier, Vitest with type tests and coverage, dependency-cruiser architecture rules, knip dead-code detection, lefthook git hooks, pnpm supply-chain settings, Dependabot, and GitHub Actions CI plus mutation testing run by hand. Use this when creating a new repository, when `pnpm check` is missing or broken, when adding or changing any lint, typecheck, test, or CI configuration, when a tool in the chain is upgraded, or when someone asks which tool enforces a given rule.
---

# Project scaffold

The `code-standards` skill says what the code looks like. This skill installs the tools that
refuse code that doesn't. Every config in `assets/` was validated together against real
package versions (see "Versions" below); copy them as they are, then adjust with a reason.

## What each tool enforces

| Standard                                                                                                                                                                                                                                                                                                                                               | Enforced by                                                                                |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| Explicit types on every export                                                                                                                                                                                                                                                                                                                         | `tsconfig` `isolatedDeclarations`                                                          |
| No `enum`, `namespace`, parameter properties                                                                                                                                                                                                                                                                                                           | `tsconfig` `erasableSyntaxOnly` (Node runs each package's `src/` directly)                  |
| No `let`, no classes, no `this`, no loops, no mutation                                                                                                                                                                                                                                                                                                 | `eslint-plugin-functional`                                                                 |
| No `throw`/`try` outside `shell/`, `app/`, `stub.ts`                                                                                                                                                                                                                                                                                                   | `functional/no-throw-statements`, `no-try-statements`, per-path                            |
| Results must be handled                                                                                                                                                                                                                                                                                                                                | `@ninoseki/eslint-plugin-neverthrow` `must-use-result`                                     |
| No named function inside a function; no `function` decl                                                                                                                                                                                                                                                                                                | `no-restricted-syntax` selectors in `eslint.config.js`                                     |
| No `enum`, no default export, no `null` literal                                                                                                                                                                                                                                                                                                        | `no-restricted-syntax`                                                                     |
| ≤150 lines/file, ≤40 lines/function, ≤3 params, cx ≤8                                                                                                                                                                                                                                                                                                  | core ESLint `max-lines`, `max-lines-per-function`, `max-params`, `complexity`              |
| `type` over `interface`; `ReadonlyArray<T>`; `readonly` keyword                                                                                                                                                                                                                                                                                        | `@typescript-eslint/consistent-type-definitions`, `array-type`; `functional/readonly-type` |
| JSDoc on every export, `@param`/`@returns` described, no types in JSDoc, `@errors` allowed                                                                                                                                                                                                                                                             | `eslint-plugin-jsdoc`                                                                      |
| Relative imports carry `.ts`; no cycles; no default exports                                                                                                                                                                                                                                                                                            | `eslint-plugin-import-x`                                                                   |
| Every directory in a package's `src/` is a module entered only through its `index.ts`, at every depth ≤5 (unimported test files included); no own-barrel imports; barrels only re-export; `core/` never imports `shell/`/`app/`; `core/` imports nothing from outside its package's `src/` but neverthrow and `#shared`, type-only imports included, and its tests and `test-support/` add only vitest and fast-check; neither `core/` nor `shell/` imports a `ui/`; `shared` is a leaf; a package imports no other package but `shared`, and that only through its barrel; nothing imports a package's `src/app/`; no cycles, orphans, or unresolvable imports; prod never imports tests or `test-support/` | `.dependency-cruiser.cjs`                                                                  |
| An import of types only is erased (`import type`, not `import { type X }`)                                                                                                                                                                                                                                                                            | `@typescript-eslint/no-import-type-side-effects`                                           |
| `core/` reaches no `shell/` or `app/` module, and neither `core/` nor `shell/` a `ui/` one, at run time, through barrels included (type-only imports aside)                                                                                                                                                                                                                                           | `.dependency-cruiser.runtime.cjs`, the second pass of `pnpm deps`                          |
| A barrel declares nothing: no type, no const, no import-then-export                                                                                                                                                                                                                                                                                    | `no-restricted-syntax` on `packages/*/src/**/index.{ts,tsx}`                                |
| `test-support/` is test code                                                                                                                                                                                                                                                                                                                           | ESLint's Tests override, coverage's and Stryker's excludes, dependency-cruiser             |
| No contract left unimplemented                                                                                                                                                                                                                                                                                                                         | `pnpm no-stubs` (`git grep` for `@stub` under `packages/`), the last step of `pnpm check`  |
| No unused files, exports, or dependencies                                                                                                                                                                                                                                                                                                              | `knip`                                                                                     |
| Tests red before green, type tests, coverage thresholds                                                                                                                                                                                                                                                                                                | `vitest` (`typecheck.enabled`, `coverage.thresholds`)                                      |
| A test that depends on the clock or the machine can't refuse a push: slow tests run in CI only, perf tests by hand only | `vitest --mode` (`slow`, `perf`, `full`) in each package's `vitest.config.ts`; `pnpm test:slow`, `pnpm perf`, `pnpm coverage` |
| Tests that assert something                                                                                                                                                                                                                                                                                                                            | Stryker mutation score, by hand                                                            |
| Nothing lands unformatted/unlinted/untyped                                                                                                                                                                                                                                                                                                             | `lefthook` pre-commit and pre-push, CI `pnpm check`                                        |
| Fresh/malicious package versions, install scripts                                                                                                                                                                                                                                                                                                      | `pnpm-workspace.yaml` `minimumReleaseAge`, `allowBuilds`                                   |

## Procedure for a new repository

1. Build it with the script, from the repository's root:

   ```bash
   node .claude/skills/project-scaffold/bootstrap.cjs --name myproj
   ```

   It copies everything in `assets/` there, renames `gitignore` and `gitattributes` to their
   dotted names (they ship undotted because npm strips a dotted `.gitignore` out of every
   tarball it builds), puts the name in the three manifests (the root's `name` and the
   packages' `@myproj/…` scope), sets `packageManager` to the pnpm that runs it (CI's
   `pnpm/action-setup` reads it), and installs `toolchain.json`: the root's devDependencies
   with `pnpm add -Dw`, each package's runtime dependencies with `--filter`, then
   `pnpm exec lefthook install`.

   Before it writes anything it checks three things, and stops on the first that fails. Git:
   the target must be a work tree's root (it runs `git init` in a directory outside any
   repository), not a directory below a root, a bare repository or a `.git` directory, and
   any other git failure is reported as git printed it. pnpm: major 11 or later, the major
   these configs were measured on (`allowBuilds` arrived in 10.26 and `minimumReleaseAge` in
   10.16). The destinations: a file where a directory must go, or anything but a regular file
   where a file must go, stops the run whatever the flags. A regular file already there is a
   clash: every clash is listed and nothing written, and `--overwrite` replaces them (a
   repository created with GitHub's `.gitignore`, or a rerun after a failed install).

   The checks don't lock anything, so the copy re-checks as it writes. Every file is staged
   in a fresh temp file beside its destination. Without `--overwrite` it is published by a
   hard link (or a `COPYFILE_EXCL` copy where links aren't supported), which fails if a file
   has appeared there since the check: that file keeps its bytes, the run stops and says how
   many files it had written. With `--overwrite` the staged file is renamed over the old one,
   so another name for the same file (a hard link to a backup outside the target) keeps its
   bytes, and it takes the old file's permission bits, so a 0600 file stays 0600.
   `--overwrite` replaces regular files only, at write time as at the check: a destination
   that has become a symlink or anything else stops the run in either mode. Directories are
   made one level at a time without following links, and a directory that has become a link
   out of the target stops the run. Each file is written once, in its final form:
   `package.json` already carries `packageManager`. A failed write removes its temp file.

   `--target <dir>` builds elsewhere and `--no-lefthook` leaves lefthook out. `--no-install`
   only copies: it skips the git and pnpm checks, `git init` and every install, and leaves
   `package.json`'s `packageManager` at the template's pin (`pnpm@11.25.0`). CI's scaffold job
   runs the same script, so the procedure and CI install the same list.

   Ranges in `toolchain.json`: TypeScript is held at 6 because typescript-eslint's peer range
   excludes 7 (Dependabot ignores TypeScript majors for the same reason), and `@types/node` at 24 because CI and `engines` run Node 24, and a newer
   major types APIs Node 24 lacks. Everything else takes its newest release that is older than
   `minimumReleaseAge`. `@typescript/native-preview` supplies `tsgo` for fast typechecks.
   `pnpm approve-builds` isn't needed: `allowBuilds` in `pnpm-workspace.yaml` already decides
   every install script the toolchain has, and pnpm adds a placeholder there for any new one.

   Add `drizzle-orm drizzle-zod` (and `-D drizzle-kit`) to the package that has a database,
   and add all three to that workspace's `ignoreDependencies` in `knip.json` until knip finds
   them on its own (an import for the first two, a drizzle config for the CLI), for the
   reason `neverthrow` and `zod` are there for `packages/app` (installed before any code
   imports them). `esbuild`, which drizzle-kit pulls in, is already in
   `allowBuilds` as `false` (its binary is an optional dependency; the script only validates),
   and drizzle-kit's old `@esbuild-kit/core-utils` esbuild is already overridden.

2. Run `pnpm check` and `pnpm coverage`. On the starter tree both pass, with seven test files
   in `packages/shared/src/` (`errors.test.ts`, `describeCause.test.ts` and
   `boundMessage.test.ts`; `index.test.ts`, the barrel's acceptance test that every module
   has, and `test-support/index.test.ts`, its builder module's; and the type tests
   `brand.test-d.ts` and `index.test-d.ts`), 105 tests, and an empty domain list. Coverage adds
   the two slow tests, `errors.slow.test.ts` and `boundMessage.slow.test.ts`; the perf test
   `boundMessage.perf.test.ts` runs only by hand. Knip prints
   configuration hints and exits 0: `lefthook` (see Versions) and `packages/app`'s entry
   patterns, which match nothing until its first domain. If a step fails here, the
   environment differs from the validated one; fix the environment before touching the
   configs.
3. Fill in `CLAUDE.md`'s project paragraph and the `build`, `e2e`, and deploy commands.
   `build` and `e2e` ship as no-op placeholders; replace them when the project has something to build or run end to end.
4. Commit. The first effort can now start with `claude` (the orchestrator), or `claude --agent architect` for a solo architect.

## Procedure for an existing repository

Copy the configs one at a time, running the matching script after each (`pnpm lint`, `pnpm deps`,
…). Expect the dependency-cruiser and functional rules to fail on legacy code; that's information
for the architect's review, not something to silence. Turn a rule to `warn` only with a dated
comment saying which contribution turns it back to `error`.

A project bootstrapped before 2026-12-02 gets this skill with a `--force` upgrade, but not the
configs it describes. To take that day's fixes, copy from `assets/` what this list names.
To see what else differs, compare each root file with its copy under the upgraded
`.claude/skills/project-scaffold/assets/` (`git diff --no-index lefthook.yml
.claude/skills/project-scaffold/assets/lefthook.yml`, and so on):
- whole, then put back the project's own additions (a react-hooks block, say):
  `.dependency-cruiser.cjs` (core, shell, ui and test-support matched below `src/`, the core
  and test rules, `ui-is-the-edge`, `max-depth-module`, `dist/` excluded,
  `getBuiltinModule` counted), the new `.dependency-cruiser.runtime.cjs`, and
  `eslint.config.js` (ignores, test-support as tests, the barrel rule,
  `no-import-type-side-effects`, `ignoreTypePattern`);
- in `package.json`: `engines`, `deps` (now two passes), `deps:graph`, the new `no-stubs`,
  and `check` (which ends with it);
- in `knip.json`: the `ignoreIssues` line, only for a package that doesn't yet import
  through both `#shared` and `#<domain>`. First remove any knip pin and its Dependabot
  `ignore`, because knip before 6.45 refuses the line;
- in `stryker.config.json`, the `test-support` exclude; in `vitest.config.ts`, the coverage
  exclude's `main.{ts,tsx}`; in `lefthook.yml`, `tsx` in the format and lint globs;
- in `.github/workflows/ci.yml`, the comment above `pnpm check`'s `NODE_OPTIONS` (16 GB
  public runners, 8 GB private; the value is unchanged);
- in `.github/dependabot.yml`, the `ignore` list: `@types/node` majors and `typescript`
  majors. Then `pnpm add -Dw @types/node@^24` and, if a TypeScript 7 got in,
  `pnpm add -Dw typescript@6`;
- `packages/shared/src/`, every file but `brand.ts`, `brand.test-d.ts` and `index.ts`:
  `errors.ts`, `describeCause.ts`, `boundMessage.ts`, `stub.ts`; `errors.test.ts`,
  `describeCause.test.ts`, `boundMessage.test.ts`, `errors.slow.test.ts`,
  `boundMessage.slow.test.ts`, `boundMessage.perf.test.ts`; `index.test.ts` and
  `index.test-d.ts` (the barrel's acceptance tests, which now pin `Unexpected`'s and
  `NotImplemented`'s shapes); and `test-support/` (`anyCause.ts`, `index.ts`,
  `index.test.ts`).

`Unexpected` gained an enumerable `message`, so code that built one as a literal no longer
typechecks, and a test that compared one to `{ kind, cause }` (the old starter's did) fails.

## Decisions baked into the configs

- **A pnpm workspace under `packages/`.** Each package is `packages/<name>/` with its own
  `package.json`, `vitest.config.ts` and `src/`. `packages/shared` holds what every package
  uses, and `packages/app` is the application, with its composition root at `src/app/` and
  its domains beside it. A second deployable (a web front end, an MCP server) is another
  package beside `app`, with its own `src/app/`. The root run covers them all: vitest
  `projects`, one tsconfig over `packages/*/src`, knip `workspaces`, and dependency-cruiser
  over `packages`. Packages talk only through `shared`: the cross-package rules refuse an
  import of any other package, and an import of `shared` past its barrel.
- **`#<domain>` subpath imports, not `@/` paths.** Node 24 runs `.ts` source directly and does not
  read `tsconfig` `paths`, but it does resolve `package.json` `imports`. In each package,
  `"#*": "./src/*/index.ts"` maps `#orders` to the domain barrel and nothing else, which is
  exactly the cross-domain rule. `"#shared": "@<project-name>/shared"` comes first and maps to
  the shared package, whose `exports` is its barrel. TypeScript (`nodenext`), Vitest, ESLint's
  resolver, and dependency-cruiser all follow both.
- **`#shared` is aliased in the vitest config of every package that imports it** (today
  `packages/app`'s; shared's needs none). Under Stryker the sandbox's `node_modules` is a
  junction back to the original tree, so the workspace link would load the unmutated shared
  source. The alias resolves it from the config file instead.
- **Adding a package** copies `packages/app`'s shape: a `package.json` with the `"#shared"`
  and `"#*"` imports and an `"@<project-name>/shared": "workspace:*"` dependency, a
  `vitest.config.ts` with the alias and the suite lines (below), and a `knip.json` workspace
  with app's `ignoreIssues` line (next) and its composition root in `entry` when no script
  names it. The root configs already glob `packages/*`, and ESLint's default-project cap is
  raised for their config files. A browser package needs more: code-standards, A browser
  package. Measured with a React package on 2026-12-02 (see Versions).
- **knip's `subpaths` check is off for `packages/app/package.json` until it's true.** From
  knip 6.45 an `imports` key nothing uses is an issue, and on the starter tree nothing imports
  through `#shared` or `#*` yet, so a fresh bootstrap failed `pnpm check`
  (claude-functional-typescript#43). `ignoreIssues: { "package.json": ["subpaths"] }` in the
  workspace switches it off for that file only. Once the package imports through both, remove
  the line: knip prints no hint when it stops being needed (measured with a domain using both),
  and while it stays, a stale `imports` key goes unreported. knip 6.44 and older refuse the
  line ("Invalid input", exit 2) because they don't know the issue type; 6.45 and newer load
  it. A project that pinned knip at 6.44.1 for claude-functional-typescript#43 removes the pin
  and its Dependabot `ignore`
  before taking this `knip.json`. Pinning was the other option and it failed twice
  downstream: `pnpm add --save-exact` kept the caret, and Dependabot's grouped update would
  have undone it.
- **`no-stubs` ends `pnpm check`.** It runs
  `git grep -n --untracked --no-recurse-submodules -e @stub -- packages` and fails the check
  while any contract marker is left, so a contract whose implementor never ran can't merge,
  though nothing calls it. It matches the bare substring `@stub`, as the write guard does. It
  fails closed: a short `node -e` maps git grep's exit 1 (nothing found) to 0, its exit 0
  (found) to 1, and anything else (an error such as "not a git repository" or a bad config
  value, a signal, git missing) to 2 with "git grep failed …, so nothing was checked". A shell
  `&& exit 1 || exit 0` passed every one of those errors. `--no-recurse-submodules` keeps a
  user's `submodule.recurse=true` from making the grep refuse `--untracked`. Node runs the
  script, so the same text works under sh and cmd (which pnpm uses on Windows). Not searched:
  ignored files, submodules and nested repositories, symlinks (git greps regular files only),
  and a file git can't read, which it reports on stderr and skips while still exiting 1
  (`pnpm typecheck`, earlier in `check`, fails on an unreadable source file). The orchestrated
  loop is unaffected:
  stubs exist only between a phase's contracts and its bodies, and the effort is pushed after
  its last phase. The standards' own `// @stub` examples live under `.claude/`, outside the
  pathspec, and `stub.ts` carries no marker.
- **`test-support/` is test code everywhere.** ESLint applies the Tests override to
  `packages/*/src/**/test-support/**`, coverage and Stryker leave it out, and
  dependency-cruiser's `no-test-imports-in-prod` refuses an import of it from production code
  (claude-functional-typescript#32, claude-functional-typescript#29). Under `core/`, its own
  rule lets tests and builders
  add vitest and fast-check and nothing else.
- **Layers are matched below `src/`.** `layer(name)` in `.dependency-cruiser.cjs` is
  `^(packages/[^/]+/src)/(?:name/|.*/name/)`, for `core`, `shell`, `ui` and `test-support`, so
  a workspace package named `core` isn't taken for functional core. It is an alternation
  because dependency-cruiser refuses a nested quantifier such as `(.*/)?` or `(?:[^/]+/)*`
  as "an unsafe regular expression" when it loads the config; rewrite any such suggestion
  the same way. Production core's rule
  checks every edge by where it lands, so a relative import out of `src/` and a type-only
  import of any package both fail.
- **A second dependency-cruiser pass checks what core reaches at run time.** `core-is-pure`
  sees direct imports only, and a domain's barrel may re-export its shell, so core could call
  I/O through `#queues`. `.dependency-cruiser.runtime.cjs` drops type-only edges
  (`tsPreCompilationDeps: false`) and fails any core module from which a `shell/` or `app/`
  module is reachable; `pnpm deps` runs it after the main config, which keeps type-only edges
  because its own rules need them. Found by review downstream (genesys-userconfig-editor#2).
  `ui-is-the-edge` has the same twin there, so `core/` and `shell/` can't load another
  domain's `ui/` (and React) through its barrel either (claude-functional-typescript#46).
- **`import { type X }` alone is refused.** Under `verbatimModuleSyntax` it leaves
  `import {} from 'm'`, which still loads `m`: measured under Node 24, the module ran, and
  the runtime pass counts the edge. `no-import-type-side-effects` makes it `import type`,
  which is erased. `consistent-type-imports` keeps its inline fix style for mixed imports.
- **Three test suites, chosen by vitest mode.** Each package's `vitest.config.ts` is a function
  of the mode. With none it runs the normal suite: every `*.test.{ts,tsx}` except the next two.
  `--mode slow` runs only `*.slow.test.{ts,tsx}`, `--mode perf` only `*.perf.test.{ts,tsx}`,
  and `--mode full` the normal and slow suites together. Any other mode is the normal suite, so
  a misspelt mode runs the wrong tests without saying so. The root run passes its mode to every
  project, and a file can be run alone in its mode (`vitest run --mode slow <file>`).
  - `pnpm test` (and so `pnpm check`, pre-push and CI's check step) is the normal suite.
  - `pnpm coverage` is mode `full`. That is where CI runs the slow suite, once, and it lets
    code only a slow test reaches count toward the thresholds.
  - `pnpm test:slow` and `pnpm perf` run one suite each. No hook and no workflow runs
    `pnpm perf`.
  - Mutation testing stays on the normal suite, so Stryker reports every mutant in code only a
    slow test reaches as `NoCoverage`, and each counts against the score. One such function
    took the starter tree from 100 to 60, under the `break` threshold, so `pnpm mutation`
    exited 1. Cover the logic with a normal test (a fake clock, a smaller input) where the
    contract allows one. A wall-clock test is a perf test now, which keeps it out of
    Stryker's sandbox, where it would fail (see Versions).
  - A mode, because the alternatives fail: an env variable in a pnpm script doesn't work under
    cmd on Windows, and a second config that `extends` the first gets its `include`
    concatenated with the first's by Vite.
  - Every package's config repeats the suite lines. A package whose config lacks them runs its
    slow and perf tests in every `pnpm check`.
  - A project bootstrapped before the suites gets the hooks and the agents' rules with a
    `--force` upgrade, but not these configs. Copy four things from `assets/`: the `test:slow`,
    `perf` and `coverage` scripts, the suite lines into each package's `vitest.config.ts`, the
    `no-own-barrel` lookahead, and the comments in `ci.yml` and `lefthook.yml`. Until then a
    test named `*.slow.test.ts` or `*.perf.test.ts` still runs in `pnpm test`.
  - The file names still end in `.test.ts`, so ESLint's test relaxations, coverage's and
    Stryker's excludes and knip treat them as tests. `no-own-barrel` exempts a module's
    `index.slow.test.ts` and `index.perf.test.ts` as it does `index.test.ts`.
- **A designer's folder is outside the format check.** `.prettierignore` lists
  `contributions/**/design`: the designer agent writes its pages and notes there, runs no
  formatter, and publishes the pages as they are. Without the line a design folder fails
  `prettier --check .`, and so `pnpm check` and the pre-push hook (measured in a scratch
  project, 2026-11-10). A project bootstrapped before the designer gets the agent with a
  `--force` upgrade but not this line, because the upgrade copies `.claude/` and
  `CLAUDE.md` only. The main session checks for it before it spawns a designer and adds it; a
  designer run alone tells the owner to.
- **dependency-cruiser generates depth 0 too.** A package's `src/` is itself a module, so
  `packages/shared/src/index.ts` is a depth-0 barrel and keeps the barrel-only and
  own-barrel rules.
- **Relative imports carry `.ts`.** Same reason: Node needs the extension. `allowImportingTsExtensions`
  and `rewriteRelativeImportExtensions` keep tsc happy now and if the project ever emits JS.
- **`noEmit` in the main tsconfig.** There is no build step; `declaration: true` exists only so
  `isolatedDeclarations` can run.
- **Config files are outside the project.** `tsconfig` includes `packages/*/src` only; ESLint
  lints `*.config.{js,ts}` and `packages/*/*.config.ts` through `allowDefaultProject`;
  `.dependency-cruiser.cjs` is ignored by ESLint. Knip ignores `.claude/**`, because its
  vitest plugin would otherwise take the vendored scaffold's own test files as the root
  workspace's.
- **Tests are exempt from size and immutability rules and from `must-use-result`**, since a test
  asserts on `isOk()`/`isErr()` rather than consuming the Result. `test-support/` builders are
  tests here too.
- **`prefer-immutable-types` ignores `ResultAsync<…>` and `ReactElement`.** neverthrow's
  `ResultAsync` keeps its promise in a private mutable field and `@types/react` declares
  `ReactElement`'s fields mutable, so the rule refused every async shell function and every
  component that names its return type. `settings.immutability` overrides didn't clear them
  downstream (claude-functional-typescript#31).
- **A barrel declares nothing.** dependency-cruiser checks where a barrel's re-exports come
  from, but a declaration makes no import edge, so ESLint refuses anything in an `index.ts`
  but `export … from`. Its override repeats the base `no-restricted-syntax` list
  (`restrictedSyntax`), because flat config replaces a rule's options rather than merging
  them.
- **`stub()` takes the contract's parameters.** `return stub('name', a, b)` keeps
  `no-unused-vars` on for real code while stubs stay clean.
- **Unused-arg rule ignores `_`-prefixed names**, for deps a shell function receives but does not use yet.
- **`pnpm-workspace.yaml` uses `allowBuilds`** (pnpm 11), not the older `onlyBuiltDependencies`.
- **Module boundaries are generated per depth.** dependency-cruiser matches paths by regex and
  can't ask the filesystem "is there an index.ts above this file", so `.dependency-cruiser.cjs`
  generates the boundary, own-barrel, and barrel-only rules for depths 0–5 (0 is a package's
  `src/` itself). Raise `MAX_DEPTH`
  there if the standards ever allow deeper trees.
- **Mutation testing runs by hand.** It is too slow for the loop and too slow for a schedule
  nobody reads, so `nightly.yml` has no schedule: dispatch it when you want the score. Its job
  is to catch tests that pass without asserting.

## Versions

Validated on 2026-09-05 with: typescript 6.0.3, typescript-eslint 8.69, eslint 10.9,
eslint-plugin-functional 10.0, eslint-plugin-jsdoc 64.3, eslint-plugin-import-x 4.17,
eslint-import-resolver-typescript 4.4, @ninoseki/eslint-plugin-neverthrow 0.3, vitest 5.0,
dependency-cruiser 18.2, knip 6.34, prettier 3.9, lefthook 2.1, pnpm 11.25, neverthrow 8.2.
Every script in `package.json` was run green on the starter tree and on a sample domain with a
stub contract, and the dependency-cruiser and lint rules were each shown to fire on a deliberate
violation (re-verified 2026-09-17 for the nested-module rules with a four-deep tree and ten
illegal imports). Knip's config was first executed on 2026-10-01 (knip 6.39) on a freshly bootstrapped
Windows project: `neverthrow` and `zod` are in `ignoreDependencies` because the starter tree
installs them before any code imports them, and `dot` (Graphviz, for `deps:graph`) is in
`ignoreBinaries`; an unused file is still reported. Stryker's config was first executed on
2026-10-12 (Stryker 10.0, pnpm 11), on a project of 780 mutated files, and needed three changes.
Under pnpm's isolated layout, Stryker can't discover `@stryker-mutator/vitest-runner` by itself,
so `plugins` names it. The initial test run of a large suite outlasts the default five-minute
`dryRunTimeoutMinutes`, so it is 30. And a test that asserts wall-clock time fails in
Stryker's instrumented sandbox and nowhere else; since 2026-11-10 it is a perf test, which
Stryker's run doesn't collect. A test that reads source files as text fails there too: make it
skip itself under mutation, or keep it out of the run with a Stryker-only vitest config
(`vitest.configFile` in `stryker.config.json`).

Re-validated downstream on 2026-10-28 (genesys-alerts-manager, a fresh bootstrap) with eslint
10.13, typescript-eslint 8.72, eslint-plugin-jsdoc 65.4.2 (adds `jsdoc/escape-inline-tags`;
the negative cases above all still refused), dependency-cruiser 18.7, knip 6.43, lefthook 2.2,
Stryker 10.1, pnpm 11.25. That bootstrap found six asset defects fixed in claude-functional-typescript#14 (the
barrel acceptance test refused by `no-own-barrel`, no `src/shared/index.test.ts` in the
starter tree, `eslint.config.js` past its own `max-lines`, `stryker.config.json` not
prettier-formatted, the vendored `.claude/` failing `format:check`, `.pnpm-store/`
untracked). Measured here the same day: with `lefthook.yml` present, knip
6.43.0 still reports `lefthook` as an unused devDependency when it leaves
`ignoreDependencies`, so it stays there.

Re-validated on 2026-10-31 (genesys-billing-manager, a fresh bootstrap with drizzle; then
these assets bootstrapped again in a scratch project) with knip 6.44.0, eslint 10.13, vitest
5.0.5, pnpm 11.25. Three changes came of it:
- **`neverthrow` leaves `ignoreDependencies`.** The starter tree's `src/shared/index.test.ts`
  imports it, and knip is clean without the entry.
- **`lefthook` stays, and here is why.** Knip's Lefthook plugin counts `lefthook` as used only
  while lefthook's git hooks are installed in `.git/hooks`. In a checkout with them, knip
  prints the hint "Remove from ignoreDependencies" (a hint, exit 0). Without them (a fresh
  clone, a failed `lefthook install`) it reports an unused devDependency and fails. Measured
  both ways in one repo by moving the hooks aside. So the hint is not a reason to remove it.
- **Type tests and audit overrides.** `knip.json` lists `src/**/*.test-d.{ts,tsx}` as
  entries, because knip's vitest plugin reads only `test.include`, not `typecheck.include`,
  and would report every type test as unused. The starter tree gains `Brand` type tests. A
  fresh bootstrap's `pnpm audit` shows 7 advisories, 1 high, all in dev tooling. The
  `overrides` in `pnpm-workspace.yaml` (`qs`, `deepmerge-ts`, drizzle-kit's esbuild) take it
  to 1 moderate (`minimatch` under eslint, left alone; the file says why), with and without
  drizzle installed. `drizzle-kit generate` wrote a correct migration under them.
- **Workflow actions.** `actions/checkout@v7`, `pnpm/action-setup@v6`,
  `actions/setup-node@v7` and `actions/upload-artifact@v7`, which are the four bumps Dependabot
  opened on day one downstream. Each one's PR CI passed there, and a dispatched nightly
  passed with all four, the artifact upload included. `pnpm/action-setup@v6` also ends the
  Node 20 deprecation warning that v4 printed.

Moved to a pnpm workspace on 2026-11-03 (genesys-action-editor, at the owner's request). The
starter tree's `src/shared` and `src/app` became `packages/shared/src` and
`packages/app/src/app`, after genesys-auth-provider's workspace, which had run under these
tools since 2026-10-16. Measured twice: in genesys-action-editor, and by bootstrapping
these assets in a fresh scratch project with this procedure (pnpm 11.25.0, eslint 10.14,
typescript-eslint 8.72.1, vitest 5.0.5, knip 6.44.1, dependency-cruiser 18.7.1, Stryker
10.1.1). In both:
- Every script exits 0: 4 test files, 9 tests, depcruise over 16 modules, 100% coverage,
  and a mutation score of 100.
- In the scratch project, `lefthook install` failed (`lefthook.exe` was missing from a store
  under the temp dir, as on 2026-10-31). Knip still reported nothing for `lefthook` there.
- Downstream, each new rule refused a deliberate violation: another package's domain,
  `shared` past its barrel, `shared` importing `app`, and a domain importing `src/app/`.
- A sample domain whose `core/` imports `#shared` passed lint, depcruise, vitest and a run
  under Node (`#orders` → `#shared`).

Three test suites added on 2026-11-10, after genesys-auth-provider, which split a perf suite
out on 2026-11-09 after a slow jsdom test refused three pushes under the suite's own load. The
slow suite and mode `full` are new here. Measured in one place only: a scratch project on
Windows made by copying these assets and installing the toolchain without lefthook (vitest
5.1.0, knip 6.44, dependency-cruiser 18.7, eslint 10.14, Stryker 10.1.1, pnpm 11.24), with a
slow test, a perf test and a barrel-level `index.slow.test.ts` planted in `packages/shared`.
- `vitest list` collected the 4 starter files with no mode, the 2 slow files with
  `--mode slow`, the perf file with `--mode perf`, and the starter and slow files (6) with
  `--mode full`, each through the root config's `projects`.
- One file ran alone in its mode. The same slow file with no mode exited 1 with "No test files
  found", which is why the per-edit hook gives slow and perf tests no vitest run.
- `pnpm check` passed with the three files present; `pnpm coverage` ran 6 files at 100%; knip
  reported nothing for them.
- dependency-cruiser refused `index.slow.test.ts` (`no-own-barrel-0`) before the lookahead
  changed, and passed after.
- `pnpm mutation` scored 100, and its dry run ran the normal suite's 3 tests only.
- A `.tsx` slow test and a `.tsx` perf test planted in `packages/app` were each collected in
  their own mode only, and the slow one ran alone by file.
- `process.env.NODE_ENV` was `test` in every mode; only `import.meta.env.MODE` changed.
- Modes `constructor`, `__proto__` and `toString` threw a TypeError from the suite lookup
  until it used `Object.hasOwn`; with it, each ran the 4 normal files, as a misspelt mode does.
  `assets.test.cjs`, beside `assets/`, pins the table for both configs under node with a
  stubbed `vitest/config`; change the suite lines and it must still pass.
- A function reached only by a slow test: 2 mutants, both `NoCoverage`, score 60, exit 1.

Not measured: Linux, and the CI workflow itself.

Re-validated on 2026-12-02 for claude-functional-typescript#45 and the issues beside it, in
one place: scratch projects on Windows 11, Node 24.19.0, pnpm 11.24.0, each built from these
assets by `bootstrap.cjs`. Four used `--no-lefthook`; one, in a shorter directory, ran the
default path, lefthook included: it synced the pre-commit and pre-push hooks, left
`pnpm-workspace.yaml` untouched (so no build script went undecided), and passed `pnpm check`.
Resolved that day: typescript 6.0.3, `@typescript/native-preview` 7.0.0-dev.20260707.2, `@types/node`
24.19.4, eslint 10.16.0, typescript-eslint 8.74.0, eslint-plugin-functional 10.0.1,
eslint-plugin-jsdoc 65.6.3, eslint-plugin-import-x 4.18.1, eslint-import-resolver-typescript
4.4.5, `@ninoseki/eslint-plugin-neverthrow` 0.4.0, vitest 5.1.2, fast-check 4.11.0,
dependency-cruiser 18.9.0, knip 6.49.0, prettier 3.10.1, Stryker 10.1.1, neverthrow 8.2.0,
zod 4.6.7.
- The unchanged assets reproduced claude-functional-typescript#43: `pnpm check` exited 1 at
  knip ("Unused subpaths (2)").
- The changed starter tree, with `packages/shared/src/` ported from genesys-userconfig-editor#2
  at `5cea9eb` (every file's git blob SHA matched, with one intended exception: `index.test.ts`
  is `9c9811a` here against `87fdeb7` downstream, because this repo adds one assertion that
  `NotImplemented` is frozen; without that line it hashes to `87fdeb7`): `pnpm check` exit 0 (7 test files, 105
  tests, both dependency-cruiser passes over 29 modules); `pnpm test:slow` 2 tests in 2 s;
  `pnpm coverage` 107 tests, 100%; `boundMessage.perf.test.ts` run by file, 2 pass;
  `pnpm mutation` 100 (83 mutants, none in `test-support/`). With
  `detectProcessBuiltinModuleCalls`, a core file calling `process.getBuiltinModule('fs')` is
  refused by `core-has-no-dependencies`; without it, only `no-orphans` saw the file.
  With the old `mutate` list Stryker took 40 mutants from `test-support/anyCause.ts`, 7 of
  which survived, and shared's score fell to 93.
- dependency-cruiser, each rule shown both ways on planted files. The new rules refused, in
  production `core/`: vitest, a type-only zod import, `node:fs`, a relative import out of
  `src/`, a `.tsx` file and a nested `core/` file; zod in a core `*.test-d.ts`; `node:fs` in
  a core `test-support/` file; production importing `test-support/`; `core/` and `shell/`
  importing `ui/`; an unimported test six directories down. They passed neverthrow (value and
  type-only), `#shared`, `../types.ts`, core tests with vitest and fast-check, `ui/` importing
  `core/`, and `packages/core/src/shell/` importing `node:fs`. The old rules caught 2 of
  those 12 and refused the last. A built `packages/app/dist/` bundle: no-orphans with the old
  config, excluded with the new. The runtime pass refused a core file calling another
  domain's shell through `#queues` and passed the same import made type-only; the main config
  passes both. Its ui twin refused a shell file importing a value from `#greet` (whose barrel
  re-exports its `ui/`) and an inline `import { type HelloProps }` from it, and passed
  `import type { HelloProps }`; the main config passes all three.
- `no-import-type-side-effects` refused the inline form and passed `import type` and a mixed
  `import { ok, type Result }`; the old config passed the inline form. Under Node 24 a file
  with `import { type Thing } from './side.ts'` loaded `side.ts`; with `import type` it didn't.
- `bootstrap.test.cjs` covers the review round's cases: a file named `packages` in the
  target, with and without `--overwrite` (nothing written, originals intact); a directory
  where `package.json` goes; a bare repository, a `.git` directory, a bad git config and no
  git on `PATH` (each refused before copying, with git's message); pnpm 9.15, 10.16, 10.26 and
  10.33 refused, 11 and 12 accepted (the pnpm check is unit-tested; only 11.24 was run).
- `assets.test.cjs` and `bootstrap.test.cjs` also ran on Linux, in `node:24-alpine` (Node
  24.22.2, git 2.54.1): 24 pass. That run first showed the preflight throwing `ENOTDIR` on a
  path below a regular file, where Windows answers `ENOENT`; the preflight now stops at the
  first ancestor that isn't a directory. git's messages there: outside a repository and at a
  mount boundary both start `fatal: not a git repository (or any `, which `gitState` takes as
  "outside"; a `GIT_DIR` naming nothing gives `fatal: not a git repository: '<path>'`, which
  it refuses. Only the node tests ran on Linux, not a bootstrap or `pnpm check`.
- For claude-functional-typescript#47: lefthook 2.2.4 given an unformatted `.tsx` with
  `lefthook run pre-commit --file` skipped format and lint ("no files for inspection") with
  the old globs and refused it with the new; dependency-cruiser 18.9 refused `(.*/)?` and
  `(?:[^/]+/)*` in a rule path ("has an unsafe regular expression. Bailing out.") and loaded
  the alternation; and the two test-guidance claims in code-standards (a matcher formatting a
  revoked proxy, a hostile fast-check fixture without `fc.toStringMethod`) were run on vitest
  5.1.2 and fast-check 4.11.0. The CI heap comment cites GitHub's runner table (16 GB public,
  8 GB private); the 8192 value was not measured on a private runner.
- `bootstrap.cjs`'s writes, measured on Windows and in `node:24-alpine`: `linkSync` and
  `copyFileSync(…, COPYFILE_EXCL)` onto an existing file both fail with EEXIST and leave it
  unchanged. Tests, through a seam that runs between the preflight and each write: a file
  that appears without `--overwrite` keeps its bytes and is reported; `packages/` turned into
  a junction to another directory stops the copy with nothing written there (a recursive
  mkdir had made `packages/app` through it); a 0600 file overwritten under umask 0002 stays
  0600 and a 0640 one under umask 0077 stays 0640 (Linux only; Windows has no such bits;
  only the second fails without the `fchmod`, measured); a destination that becomes a
  symlink (a junction on Windows) stops the copy in both modes and is left in place; every
  file is published exactly once, `package.json` with `packageManager` already set; an
  injected `ENOSPC` while staging, or `EIO` on closing, leaves no temp file and surfaces
  that error.
- ESLint, both ways: the barrel rule refused `export type Money = number` in an `index.ts` and
  passed `export type { A } from`, `export type * from`, `export * as c from`,
  `export { d } from` and a comment. A recording fake in `test-support/` passed (the old
  config refused its `push`). A `ResultAsync` return type and a `ReactElement` one passed (the
  old config rated both Mutable); `JSX.Element` is refused by both. `packages/app/dist/` and
  `.stryker-tmp/` are ignored (the old config failed on both with "not found by the project
  service").
- `no-stubs`, each case under cmd and under bash (`pnpm --config.script-shell`): exit 0 on the
  clean tree, with a `// @stub` planted under `.claude/`; exit 1 on an untracked `// @stub`
  under `packages/`, with and without `submodule.recurse=true` (set through `GIT_CONFIG_*`);
  exit 2 with a forced git error, with and without a stub (`grep.patternType=bogus`, and
  `GIT_DIR` pointing nowhere), and, run by node directly, with no git on `PATH` (ENOENT). The
  shell form it replaced exited 0 on the forced error with a stub present, and on
  `submodule.recurse=true` before `--no-recurse-submodules`. A tracked marker wasn't measured;
  finding tracked files is `git grep`'s default.
- `deps:graph`: the mkdir runs under cmd and bash. Graphviz isn't installed here, so the
  `dot -Tsvg -o` step is unmeasured.
- `engines`, read from each installed tool: eslint-plugin-jsdoc wants
  `^22.22.2 || >=24.15.0`, vitest `^22.12.0 || ^24.0.0 || >=26.0.0`, dependency-cruiser
  `^22||^24||>=26`, and every other tool less. Hence `^24.15.0 || >=26.0.0`.
- knip and the `subpaths` switch: without it, 6.45.0, 6.45.1, 6.46.0, 6.46.1 and 6.47.0 each
  report the starter's two subpaths (so 6.45 added the check, not 6.47 as the
  claude-functional-typescript#43 report guessed); with it, 6.44.1 and 6.44.2 refuse the config and 6.45.0 through 6.49.0 load it. With
  a domain importing `#orders` and `#shared`, knip printed the same hints with the line and
  without it.
- A React package (`packages/web`: React 19.3.1, `@types/react` 19.3.3, jsdom 31.0.1,
  eslint-plugin-react-hooks 7.1.1) added as code-standards says: `pnpm check` and
  `pnpm coverage` exit 0 at 100% once the coverage exclude took `main.tsx` too. Without
  `jsx` and `dom` the typecheck failed (TS17004, TS2584); without jsdom two render tests failed
  ("document is not defined"); rules-of-hooks refused a conditional hook; `process.env` in
  browser code typechecked, and `no-restricted-globals` refused it; `core/` importing React was
  refused. With Vite 8.4 installed, `import.meta.env` failed the typecheck (TS2339) until one
  web file referenced `vite/client`, after which it typechecked in `packages/app` as well. Not
  measured: a Vite build or dev server, and Stryker over a React package.
- `bootstrap.test.cjs` and `assets.test.cjs` pass under `node --test`.

When a tool's major version changes, re-run every script, re-check the negative cases (a
`let`, a nested named function, a `throw` in core, a `core/` → `shell/` import, a cross-domain
internal import, an import of another package, an import of `shared` past its barrel), and
update this section.

## Files

```
toolchain.json               what a bootstrap installs: root devDependencies, each package's runtime ones
bootstrap.cjs                builds a project from assets/ and installs toolchain.json (Procedure, step 1; CI)
bootstrap.test.cjs           node --test: the script's parts, and that the list covers what the configs use
assets.test.cjs              node --test: the vitest suite table in both package configs
assets/
  package.json               the workspace root: scripts (check ends with no-stubs), engines; no dependencies of its own
  pnpm-workspace.yaml        packages/*, allowBuilds, minimumReleaseAge, audit overrides for dev tooling
  tsconfig.json              one program over packages/*/src
  eslint.config.js
  .prettierrc.json  .prettierignore
  vitest.config.ts           projects: packages/*; v8 coverage with thresholds across them
  knip.json                  one workspace per package
  .dependency-cruiser.cjs    architecture rules
  .dependency-cruiser.runtime.cjs  what core reaches at run time; the second pass of pnpm deps
  lefthook.yml               pre-commit: prettier, eslint, typecheck (skipped while territories are live); pre-push: pnpm check (the normal test suite only)
  stryker.config.json
  gitignore                  copied to the root as .gitignore; includes .claude/locks/ and .claude/territories/
  gitattributes              copied to the root as .gitattributes; LF everywhere, so hooks run on Windows
  .github/dependabot.yml     weekly, grouped
  .github/workflows/ci.yml   pnpm check + coverage (which runs the slow suite) on PR and main; never the perf suite
  .github/workflows/nightly.yml  mutation testing
  packages/shared/package.json      @<project-name>/shared; exports its barrel
  packages/shared/vitest.config.ts  the shared project; the normal, slow and perf suites by mode; type tests off under Stryker
  packages/shared/src/{index,stub,brand,errors}.ts   the primitives the standards refer to
  packages/shared/src/describeCause.ts  Unexpected's message: any thrown value as text, never throwing (not exported)
  packages/shared/src/boundMessage.ts   cuts that message to 10,000 characters, so its JSON can't throw (not exported)
  packages/shared/src/{errors,describeCause,boundMessage}.test.ts  properties, named cases, both neverthrow mappers
  packages/shared/src/{errors,boundMessage}.slow.test.ts  the limits at the engine's maximum string length
  packages/shared/src/boundMessage.perf.test.ts  a bounded message keeps no large parent string alive (by hand)
  packages/shared/src/test-support/   anyCause, the fast-check arbitrary of every thrown shape; its own index.test.ts
                                      (ported from genesys-userconfig-editor#2 at 5cea9eb, 2026-12-02)
  packages/shared/src/index.test.ts   the barrel's acceptance test; also pins that a module's
                                      own index.test.ts may import its barrel (no-own-barrel exempts it)
  packages/shared/src/brand.test-d.ts  type tests for Brand's nominal separation (2026-10-31)
  packages/shared/src/index.test-d.ts  the barrel's type-level acceptance test (Brand re-export)
  packages/app/package.json         @<project-name>/app; #shared and #* imports, start script
  packages/app/vitest.config.ts     the app project; the same suites; aliases #shared for Stryker
  packages/app/src/app/main.ts      composition-root placeholder
```
