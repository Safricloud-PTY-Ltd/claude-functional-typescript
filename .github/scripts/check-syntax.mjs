// Parses every tracked shell script with `bash -n`, every tracked JavaScript file with
// `node --check`, and every tracked .json file with JSON.parse. Reports every failure, not the
// first, and fails when a kind matches no file at all: a check over nothing is not a pass.
//   node .github/scripts/check-syntax.mjs
// Run from the checkout. `bash` is whichever the PATH gives, so on macOS CI puts the system
// bash 3.2 first, the one a Mac runs the hooks with.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Lists tracked files matching git pathspecs.
 *
 * @param patterns - Pathspecs such as `*.sh`; `*` crosses directories.
 * @returns Slash-separated paths relative to the checkout.
 */
const tracked = (patterns) =>
  execFileSync('git', ['ls-files', '-z', '--', ...patterns], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);

/**
 * Runs a command on one file and reports its complaint.
 *
 * @returns The command's output when it exits non-zero, otherwise undefined.
 */
const complaint = (command, args, file) => {
  const r = spawnSync(command, [...args, file], { encoding: 'utf8' });
  if (r.error) return r.error.message;
  return r.status === 0 ? undefined : `${r.stderr}${r.stdout}`.trim() || `exit ${r.status}`;
};

/**
 * Says why a file is not JSON.
 *
 * @returns The parse error's message, or undefined when it parses.
 * @remarks Strict JSON: a tsconfig with comments fails here on purpose, because every tracked
 * .json in this repo is plain JSON today and the scaffold ships them that way.
 */
const jsonComplaint = (file) => {
  try {
    JSON.parse(readFileSync(file, 'utf8'));
    return undefined;
  } catch (error) {
    return error.message;
  }
};

const KINDS = [
  { name: 'bash -n', patterns: ['*.sh'], check: (file) => complaint('bash', ['-n'], file) },
  {
    name: 'node --check',
    patterns: ['*.cjs', '*.mjs', '*.js'],
    check: (file) => complaint(process.execPath, ['--check'], file),
  },
  { name: 'JSON.parse', patterns: ['*.json'], check: jsonComplaint },
];

const results = KINDS.map((kind) => {
  const files = tracked(kind.patterns);
  const failures = files
    .map((file) => [file, kind.check(file)])
    .filter(([, why]) => why !== undefined);
  return { ...kind, files, failures };
});
results.forEach(({ name, files, failures }) => {
  console.log(`${name}: ${files.length} file(s), ${failures.length} failed`);
  if (files.length === 0)
    console.error(`  no tracked file to check: the pathspec or the checkout is wrong`);
  failures.forEach(([file, why]) =>
    console.error(`  ${file}\n    ${why.split('\n').join('\n    ')}`),
  );
});
const bash = spawnSync('bash', ['-c', 'echo "$BASH_VERSION"'], { encoding: 'utf8' }).stdout.trim();
console.log(`(bash ${bash}, node ${process.version})`);
if (results.some(({ files, failures }) => files.length === 0 || failures.length > 0))
  process.exit(1);
