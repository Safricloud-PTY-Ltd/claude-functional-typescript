// @ts-check
import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';
import functional from 'eslint-plugin-functional';
import jsdoc from 'eslint-plugin-jsdoc';
import importX from 'eslint-plugin-import-x';
import neverthrow from '@ninoseki/eslint-plugin-neverthrow';
import prettier from 'eslint-config-prettier';
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript';

// Shared by the base rules and the barrel override below: flat config replaces a rule's options
// rather than merging them, so the override repeats these and adds its own.
const restrictedSyntax = [
  { selector: 'TSEnumDeclaration', message: 'Use a union of string literals.' },
  { selector: 'TSModuleDeclaration', message: 'No namespaces.' },
  { selector: 'ExportDefaultDeclaration', message: 'Named exports only.' },
  {
    selector: 'Literal[raw="null"]',
    message: 'Absence is `undefined`; convert null at the shell.',
  },
  { selector: 'FunctionDeclaration', message: 'Use `export const name = (...) => ...`.' },
  {
    selector: ':function VariableDeclarator > ArrowFunctionExpression',
    message:
      'A named function inside a function is a contract the architect has not written. Report it under Needs.',
  },
  // ESM only. A require loads a second copy outside the test runner's pipeline, which
  // silently overwrites coverage. Load late with `await import()` at an async boundary.
  {
    selector: 'ImportSpecifier[imported.name="createRequire"]',
    message: 'ESM only: use `await import()` at an async boundary, not createRequire.',
  },
  {
    selector: 'CallExpression[callee.name=/^(require|createRequire)$/]',
    message: 'ESM only: use `import` or `await import()`, not require.',
  },
  {
    selector: 'MemberExpression[object.name="require"]',
    message: 'ESM only: no require.resolve or require.cache; use import.meta.resolve.',
  },
];

export default defineConfig(
  globalIgnores([
    // A package that builds (a Vite front end, say) writes packages/<name>/dist/
    // (claude-functional-typescript#23).
    '**/dist/**',
    'coverage/**',
    'reports/**',
    // Stryker keeps its sandboxes here when a run fails; they'd fail `eslint .`.
    '.stryker-tmp/**',
    '.pnpm-store/**', // ESLint doesn't read .gitignore; pnpm makes this store in a sandbox
    '.claude/**',
    'contributions/**',
    '.dependency-cruiser.cjs',
    '.dependency-cruiser.runtime.cjs',
  ]),

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  importX.flatConfigs.recommended,
  importX.flatConfigs.typescript,
  jsdoc.configs['flat/recommended-typescript-error'],
  functional.configs.recommended,
  functional.configs.stylistic,

  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['*.config.js', '*.config.ts', 'packages/*/*.config.ts'],
          // Every package adds its vitest.config.ts (and maybe a drizzle config) to the default
          // project, whose cap is 8 files: 2 root configs and 7 packages failed `pnpm lint` with
          // "Too many files (>8)" (measured 2026-11-03). Config files are few and small.
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 64,
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    settings: {
      'import-x/resolver-next': [createTypeScriptImportResolver()],
      jsdoc: { mode: 'typescript' },
    },
    plugins: { neverthrow },
    rules: {
      // Errors are values.
      'neverthrow/must-use-result': 'error',
      'functional/no-throw-statements': 'error',
      'functional/no-try-statements': 'error',

      // No OOP, no mutation, no rebinding.
      'functional/no-classes': 'error',
      'functional/no-this-expressions': 'error',
      'functional/no-let': 'error',
      'functional/immutable-data': 'error',
      // neverthrow's ResultAsync holds its promise in a private, non-readonly field, and
      // @types/react declares ReactElement's fields mutable, so the rule rates both Mutable and
      // refuses every async shell function and every component that names its return type.
      // Nothing mutates either through its API. `settings.immutability` overrides don't clear
      // them (claude-functional-typescript#31).
      'functional/prefer-immutable-types': [
        'error',
        {
          enforcement: 'ReadonlyShallow',
          ignoreInferredTypes: true,
          ignoreTypePattern: ['^ResultAsync<', '^ReactElement$'],
        },
      ],
      'functional/type-declaration-immutability': 'off',
      'functional/readonly-type': ['error', 'keyword'],
      'functional/no-mixed-types': 'off',
      'functional/prefer-tacit': 'off',

      // Statements are fine; this is TypeScript, not Haskell.
      'functional/no-conditional-statements': 'off',
      'functional/no-expression-statements': 'off',
      'functional/no-loop-statements': 'error',
      'functional/no-return-void': 'off',
      'functional/functional-parameters': 'off',

      // Size and shape.
      'max-lines': ['error', { max: 150, skipBlankLines: true, skipComments: true }],
      'max-lines-per-function': ['error', { max: 40, skipBlankLines: true, skipComments: true }],
      'max-params': ['error', 3],
      'max-depth': ['error', 3],
      complexity: ['error', 8],
      'no-param-reassign': 'error',
      'prefer-const': 'error',
      'no-restricted-syntax': ['error', ...restrictedSyntax],

      // Types.
      '@typescript-eslint/consistent-type-definitions': ['error', 'type'],
      '@typescript-eslint/array-type': ['error', { default: 'array', readonly: 'generic' }],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // Under verbatimModuleSyntax `import { type X } from 'm'` keeps `import {} from 'm'`, which
      // still loads m (a barrel and all it re-exports); only `import type { X }` is erased.
      '@typescript-eslint/no-import-type-side-effects': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],

      // Imports.
      'import-x/no-default-export': 'error',
      'import-x/no-cycle': 'error',
      'import-x/no-named-as-default': 'off',
      'import-x/no-named-as-default-member': 'off',
      'import-x/no-relative-packages': 'error',
      'import-x/extensions': ['error', 'ignorePackages', { ts: 'always' }],

      // JSDoc is the contract.
      'jsdoc/require-jsdoc': [
        'error',
        {
          publicOnly: true,
          require: { ArrowFunctionExpression: true, FunctionDeclaration: true },
          contexts: [
            'ExportNamedDeclaration > VariableDeclaration > VariableDeclarator > ArrowFunctionExpression',
          ],
        },
      ],
      'jsdoc/require-param': 'error',
      'jsdoc/require-param-description': 'error',
      'jsdoc/require-returns': 'error',
      'jsdoc/require-returns-description': 'error',
      'jsdoc/no-types': 'error',
      'jsdoc/check-tag-names': ['error', { definedTags: ['errors'] }],
      'jsdoc/require-throws-type': 'off',
      'jsdoc/tag-lines': 'off',
    },
  },

  // Shell adapters convert a foreign, throwing API into Results.
  {
    files: [
      'packages/*/src/**/shell/**/*.{ts,tsx}',
      'packages/*/src/app/**/*.{ts,tsx}',
      'packages/shared/src/stub.ts',
    ],
    rules: {
      'functional/no-throw-statements': 'off',
      'functional/no-try-statements': 'off',
    },
  },

  // Tests: describe/it blocks are long by nature; fixtures are literal. A test-support/ module
  // holds a domain's shared test builders, which are test code too: a fake that records its
  // calls must be able to push onto an array (claude-functional-typescript#32).
  {
    files: [
      '**/*.test.{ts,tsx}',
      '**/*.test-d.{ts,tsx}',
      'packages/*/src/**/test-support/**/*.{ts,tsx}',
    ],
    rules: {
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      'jsdoc/require-jsdoc': 'off',
      'functional/immutable-data': 'off',
      'functional/prefer-immutable-types': 'off',
      'neverthrow/must-use-result': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },

  // A barrel only re-exports. dependency-cruiser checks where its exports come from, but a
  // declaration in a barrel makes no import edge for it to see (claude-functional-typescript#45).
  {
    files: ['packages/*/src/**/index.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...restrictedSyntax,
        {
          selector: 'Program > :not(ExportNamedDeclaration[source], ExportAllDeclaration)',
          message: 'A barrel only re-exports: `export { x } from` or `export type { T } from`.',
        },
      ],
    },
  },

  // Config files are not domain code. The size rules are off too: this file itself is past
  // max-lines (claude-functional-typescript#14).
  {
    files: ['*.config.js', '*.config.ts', 'packages/*/*.config.ts'],
    rules: {
      'import-x/no-default-export': 'off',
      'no-restricted-syntax': 'off',
      'jsdoc/require-jsdoc': 'off',
      'max-lines': 'off',
      'max-lines-per-function': 'off',
    },
  },

  prettier,
);
