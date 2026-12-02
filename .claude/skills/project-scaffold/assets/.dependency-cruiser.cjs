/* Architecture rules. `pnpm deps` fails on any violation.
 *
 * The model: the repo is a pnpm workspace of packages under packages/, each with its own src/.
 * Every directory under a package's src/ is a module and its index.ts is the only door.
 * Modules nest to any depth (MAX_DEPTH directories below a package's src/). Inside a module,
 * files import each other relatively and may reach into a parent's files; nothing outside a
 * module reaches past its index.ts. Rules are generated per depth because the matcher
 * is regex-based; $1 in `to` refers to the capture group in `from.path`.
 *
 * Across packages, the only import is of packages/shared, through its barrel (as `#shared`):
 * shared imports nothing from the workspace, and no package imports another. A package's
 * src/app/ is its composition root, and nothing outside it imports it.
 */
const MAX_DEPTH = 5;
const SRC = 'packages/[^/]+/src';
const dirs = (n) => `${SRC}${'/[^/]+'.repeat(n)}`;
// A directory named `name` at any depth below a package's src/, never the package's own name
// (packages/core/ is not a core layer). It captures the package's src/ as $1, which rules that
// don't use it ignore. An alternation, because depcruise refuses `(.*/)?` as an unsafe regular
// expression (claude-functional-typescript#45).
const layer = (name) => `^(${SRC})/(?:${name}/|.*/${name}/)`;
// Test files of every suite. A test-support/ module (shared test builders) is test code too.
const TEST_FILE = '\\.test(-d)?\\.tsx?$';

const perDepth = (n) => [
  {
    name: `module-boundary-${n}`,
    comment: 'From inside one depth-n module into a different depth-n module: only its index.ts',
    severity: 'error',
    from: { path: `^(${dirs(n)})/` },
    to: { path: `^${dirs(n)}/`, pathNot: ['^$1/', `^${dirs(n)}/index\\.ts$`] },
  },
  {
    name: `module-boundary-${n}-from-above`,
    comment: 'From shallower than depth n into a depth-n module: only its index.ts',
    severity: 'error',
    from: { path: `^${SRC}/`, pathNot: `^${dirs(n)}/` },
    to: { path: `^${dirs(n)}/`, pathNot: `^${dirs(n)}/index\\.ts$` },
  },
  {
    name: `no-own-barrel-${n}`,
    comment: 'Inside a module, import relatively; the barrel is for outsiders',
    severity: 'error',
    // The module's own index.test(-d).ts is the one insider that imports the barrel: it is the
    // acceptance test code-standards requires. Exempted in the lookahead, at the module's own
    // level only, so a nested module's test still can't reach a parent barrel
    // (claude-functional-typescript#14). Its slow and perf siblings (index.slow.test.ts,
    // index.perf.test.ts) are the same test, split by how long it takes.
    from: { path: `^(${dirs(n)})/(?!index\\.ts$|index(\\.(slow|perf))?\\.test(-d)?\\.tsx?$)` },
    to: { path: '^$1/index\\.ts$' },
  },
  {
    name: `barrel-only-reexports-${n}`,
    comment: 'A barrel only re-exports from inside its own module',
    severity: 'error',
    from: { path: `^(${dirs(n)})/index\\.ts$` },
    to: { pathNot: '^$1/' },
  },
];

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    { name: 'not-to-unresolvable', severity: 'error', from: {}, to: { couldNotResolve: true } },
    {
      name: 'no-orphans',
      severity: 'error',
      from: {
        orphan: true,
        pathNot: [
          '\\.test\\.tsx?$',
          '\\.test-d\\.tsx?$',
          '^packages/shared/src/stub\\.ts$',
          '^packages/[^/]+/src/app/main\\.tsx?$',
          // Each package's own vitest config is read by the root run, not imported.
          '^packages/[^/]+/vitest\\.config\\.ts$',
        ],
      },
      to: {},
    },
    {
      name: 'max-depth',
      comment: `No module deeper than ${MAX_DEPTH} directories below a package's src/`,
      severity: 'error',
      from: {},
      to: { path: `^${dirs(MAX_DEPTH + 1)}/` },
    },
    {
      // max-depth sees only imported modules. A module nothing imports (a test Vitest collects)
      // has no incoming edge, so this rule checks such modules themselves
      // (claude-functional-typescript#45).
      name: 'max-depth-module',
      comment: `No unimported module deeper than ${MAX_DEPTH} directories below a package's src/`,
      severity: 'error',
      from: {},
      module: { path: `^${dirs(MAX_DEPTH + 1)}/`, numberOfDependentsLessThan: 1 },
    },
    {
      name: 'core-is-pure',
      comment: 'core/ may not import shell/ or app/',
      severity: 'error',
      from: { path: layer('core') },
      to: { path: [layer('shell'), '^packages/[^/]+/src/app/'] },
    },
    // Production core and core's tests are separate rules (claude-functional-typescript#45): one
    // rule let production core import vitest and fast-check, and any package at all type-only.
    {
      name: 'core-has-no-dependencies',
      comment:
        'Third-party packages and node builtins live behind adapters in shell/; core uses only neverthrow and #shared, type-only imports included',
      severity: 'error',
      // Every edge is checked by where it lands, local ones included, so a relative import out of
      // the package's src/ (a config file, say) fails too.
      from: { path: layer('core'), pathNot: [TEST_FILE, layer('test-support')] },
      to: {
        pathNot: ['^$1/', '^packages/shared/src/index\\.ts$', 'node_modules/neverthrow/'],
      },
    },
    {
      name: 'core-tests-have-no-other-dependencies',
      comment: "core's tests and test-support/ add only vitest and fast-check to what core may use",
      severity: 'error',
      // Only core's tests and helpers: a path that is neither a test file nor under test-support/.
      from: {
        path: layer('core'),
        pathNot: `^(?!.*${TEST_FILE})(?!${layer('test-support').slice(1)})`,
      },
      to: {
        pathNot: [
          '^$1/',
          '^packages/shared/src/index\\.ts$',
          'node_modules/neverthrow/',
          'node_modules/fast-check/',
          'node_modules/vitest/',
        ],
      },
    },
    {
      name: 'ui-is-the-edge',
      comment:
        "A domain's ui/ (React components and hooks) sits on top: core/ and shell/ never import it",
      severity: 'error',
      from: { path: layer('(?:core|shell)') },
      to: { path: layer('ui') },
    },
    {
      name: 'shared-is-leaf',
      comment: 'shared imports nothing from the workspace',
      severity: 'error',
      from: { path: '^packages/shared/' },
      to: { path: '^packages/(?!shared/)' },
    },
    {
      name: 'cross-package-only-shared',
      comment: 'A package imports another package only when that package is shared',
      severity: 'error',
      from: { path: '^packages/([^/]+)/' },
      to: { path: '^packages/', pathNot: ['^packages/$1/', '^packages/shared/'] },
    },
    {
      name: 'shared-only-through-its-barrel',
      comment: 'Outside shared, only its index.ts is reachable',
      severity: 'error',
      from: { pathNot: '^packages/shared/' },
      to: { path: '^packages/shared/', pathNot: '^packages/shared/src/index\\.ts$' },
    },
    {
      name: 'nobody-imports-app',
      comment: "A package's src/app/ is its composition root; nothing outside it imports it",
      severity: 'error',
      from: { path: '^packages/', pathNot: '^packages/[^/]+/src/app/' },
      to: { path: '^packages/[^/]+/src/app/' },
    },
    {
      name: 'no-test-imports-in-prod',
      comment: 'Production code imports no test file and no test-support/ helper',
      severity: 'error',
      // test-support/ is test code on both sides: tests and helpers may import it, production may
      // not, so a dev-only import behind a helper can't reach production
      // (claude-functional-typescript#32).
      from: { pathNot: [TEST_FILE, layer('test-support')] },
      to: { path: [TEST_FILE, layer('test-support')] },
    },
    // Depth 0 is a package's src/ itself: packages/shared/src/index.ts is a barrel at depth 0,
    // so its barrel-only and own-barrel rules come from perDepth(0)
    // (claude-functional-typescript#22 review, round 1).
    ...Array.from({ length: MAX_DEPTH + 1 }, (_, i) => perDepth(i)).flat(),
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // process.getBuiltinModule('fs') is an import too: without this, core reaches fs past
    // core-has-no-dependencies (genesys-userconfig-editor#2, review round 9). The runtime
    // config inherits it.
    detectProcessBuiltinModuleCalls: true,
    // A package that builds (a Vite front end, say) writes its bundle here; it isn't source
    // (claude-functional-typescript#23).
    exclude: { path: '^packages/[^/]+/dist/' },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'node', 'default', 'types'],
    },
    reporterOptions: { dot: { collapsePattern: 'node_modules/[^/]+' } },
  },
};
