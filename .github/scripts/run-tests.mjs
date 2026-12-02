// Runs node's test runner over every tracked *.test.cjs and *.test.mjs under .claude/, bin/ and
// .github/. Found through the git index, so a new test file joins without a workflow edit, and
// nothing under node_modules or a scratch copy is ever picked up. Fails when it finds no test file.
//   node .github/scripts/run-tests.mjs
// Run from the checkout, from the shell whose `bash` the hooks use (Git Bash on Windows): several
// of the suites spawn `bash`.
import { execFileSync, spawnSync } from 'node:child_process';

const PATTERNS = [
  '.claude/*.test.cjs',
  '.claude/*.test.mjs',
  'bin/*.test.cjs',
  'bin/*.test.mjs',
  '.github/*.test.cjs',
  '.github/*.test.mjs',
];

const files = execFileSync('git', ['ls-files', '-z', '--', ...PATTERNS], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
if (files.length === 0) {
  console.error(`run-tests: no tracked file matches ${PATTERNS.join(' ')}`);
  process.exit(1);
}
console.log(`run-tests: ${files.length} file(s)\n  ${files.join('\n  ')}`);
const r = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
