#!/usr/bin/env node
// The test-writer's and the implementor's Bash fence. git-policy.cjs calls workerRefusal for
// every Bash (or Monitor) command either runs, before its git and gh rules, which still apply.
// They write files with Write and Edit, which the write guard fences; their shell is for the
// validation their brief names and for reading, so every word is matched against an allowlist:
//
//   pnpm exec vitest run|related|list [paths] [--run --mode slow|perf -t <name> --reporter <built-in>
//                                       --passWithNoTests --silent --no-color]
//   pnpm exec tsgo|tsc --noEmit [--pretty [false] --listFilesOnly -p <tsconfig*.json>], or --version
//   pnpm exec eslint [--max-warnings <n> --no-warn-ignored -f <built-in> --] <paths>
//   pnpm exec prettier [--check|-c --list-different|-l --ignore-unknown|-u] <paths>
//   git and gh (judged by git-policy's read-only rules); cat ls grep head tail wc pwd echo true;
//   cd <a folder inside the project>, only first and followed only by && (or nothing)
//
// joined by && || ; | or a newline, with 2>&1-style descriptor copies, and nothing else: no &,
// no ( ), no redirection to a file, no environment prefix, no word bash would expand. An exact
// leading `cd "$(pwd -W)"` (architect.md's fix for vitest's lowercase drive letter on Windows)
// is stripped before the rest is read. Allowlists, not lists of bad flags: each tool parses its
// options its own way (tsc's are case-insensitive and read @response files, vitest's take
// kebab or camel case, prettier's split clusters), so a list of bad spellings always misses one.
//
// The limit: vitest runs the tests and the code under test, which can write any file. This stops
// a casual `sed -i`, `tee` or `>`, not a test written to write files.
'use strict';
const { fromShell, repoRelative } = require('./territory.cjs');

const PWD_FIX = /^\s*cd "\$\(pwd -W\)"\s*(&&|;|$)/;
const READERS = new Set(['cat', 'ls', 'grep', 'head', 'tail', 'wc', 'pwd', 'echo', 'true']);
const JOINS = new Set(['&&', '||', ';', '|']);
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;
const REPORTERS = new Set(['default', 'verbose', 'dot', 'tree', 'tap', 'tap-flat', 'json', 'junit', 'hanging-process']);
const FORMATS = new Set(['stylish', 'json', 'json-with-metadata']);
const SHAPE = 'A test-writer or implementor runs the validation its brief names and reads: `pnpm exec vitest run|related|list`, `pnpm exec tsgo|tsc --noEmit`, `pnpm exec eslint`, `pnpm exec prettier --check` (each with its read-only flags), read-only git and gh, cat, ls, grep, head, tail, wc, echo, and cd inside the project, joined by && ; || or | (2>&1 is fine). Files change through Write and Edit, never the shell.';

// The refusal, with the reason it gives.
const workerFence = (reason) => `${reason}. ${SHAPE}`;

// The command with architect.md's Windows drive-letter fix taken off the front, if it is there.
const stripPwdFix = (command) => command.replace(PWD_FIX, '');

// Splits `--name=value` into its two halves; anything else is [word, undefined].
const halves = (w) => (w.startsWith('--') && w.includes('=') ? [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)] : [w, undefined]);

function vitestRefusal(args) {
  if (!['run', 'related', 'list'].includes(args[0])) return 'vitest starts with run, related or list';
  for (let k = 1; k < args.length; k += 1) {
    const word = args[k];
    const [name, inline] = halves(word);
    if (!name.startsWith('-')) continue;
    if (['--run', '--passWithNoTests', '--silent', '--no-color'].includes(name) && inline === undefined) continue;
    const value = inline ?? args[k + 1];
    if (inline === undefined) k += 1;
    if (name === '--mode' && ['slow', 'perf'].includes(value)) continue;
    if ((name === '-t' || name === '--testNamePattern') && value !== undefined) continue;
    if (name === '--reporter' && REPORTERS.has(value)) continue;
    return `vitest ${word}`;
  }
  return null;
}

function tscRefusal(tool, args) {
  const lower = args.map((a) => a.toLowerCase());
  if (lower.length === 1 && ['--version', '-v'].includes(lower[0])) return null;
  if (!lower.includes('--noemit')) return `${tool} without --noEmit`;
  for (let k = 0; k < lower.length; k += 1) {
    const a = lower[k];
    if (a === '--noemit' && !['true', 'false'].includes(lower[k + 1])) continue;
    if (a === '--listfilesonly') continue;
    if (a === '--pretty') { if (['true', 'false'].includes(lower[k + 1])) k += 1; continue; }
    if ((a === '-p' || a === '--project') && /(^|[\\/])tsconfig[^\\/]*\.json$/i.test(args[k + 1] ?? '')) { k += 1; continue; }
    return `${tool} ${args[k]}${a === '--noemit' ? ` ${args[k + 1]}` : ''}`;
  }
  return null;
}

function eslintRefusal(args) {
  for (let k = 0; k < args.length; k += 1) {
    const word = args[k];
    const [name, inline] = halves(word);
    if (name === '--') return null;
    if (!name.startsWith('-') || (name === '--no-warn-ignored' && inline === undefined)) continue;
    const value = inline ?? args[k + 1];
    if (inline === undefined) k += 1;
    if (name === '--max-warnings' && /^\d+$/.test(value ?? '')) continue;
    if ((name === '-f' || name === '--format') && FORMATS.has(value)) continue;
    return `eslint ${word}`;
  }
  return null;
}

const prettierRefusal = (args) => {
  const bad = args.find((a) => a.startsWith('-') && !['--check', '-c', '--list-different', '-l', '--ignore-unknown', '-u'].includes(a));
  return bad === undefined ? null : `prettier ${bad}`;
};

function pnpmRefusal(words) {
  const [, exec, tool, ...args] = words;
  if (exec !== 'exec') return `pnpm ${exec ?? ''}`.trim();
  if (tool === 'vitest') return vitestRefusal(args);
  if (tool === 'tsgo' || tool === 'tsc') return tscRefusal(tool, args);
  if (tool === 'eslint') return eslintRefusal(args);
  if (tool === 'prettier') return prettierRefusal(args);
  return `pnpm exec ${tool ?? ''}`.trim();
}


// Why a test-writer or implementor may not run this command, or null when the fence passes it
// (git-policy then applies its git and gh rules). tokens come from git-policy's tokenize, of the
// command with stripPwdFix already applied; cwd is the hook's cwd, root the project directory.
function workerRefusal(command, tokens, cwd, root) {
  const why = workerFence;
  if (CONTROL.test(command)) return why('a control character');
  const bad = tokens.find((t) => t.op && !JOINS.has(t.op) && t.op !== 'dup');
  if (bad) return why(bad.op === 'redirect' ? 'a redirection to a file' : `\`${bad.op}\``);
  if (tokens.some((t) => t.expands)) return why('a word the shell would expand ($, a glob, a brace list or a leading ~); quote it');
  // Each segment with the operator that follows it (null at the end).
  const segments = [{ words: [], next: null }];
  tokens.forEach((t) => {
    if (JOINS.has(t.op)) { segments[segments.length - 1].next = t.op; segments.push({ words: [], next: null }); } else if (!t.op) segments[segments.length - 1].words.push(t);
  });
  for (const [k, seg] of segments.entries()) {
    if (!seg.words.length) continue;
    const words = seg.words.map((t) => t.word);
    if (!seg.words[0].quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return why('an environment variable in front of a command');
    const head = words[0];
    if (head === 'cd') {
      // Only first, and only before && or nothing: after a cd that fails (`cd x || ...`,
      // `cd x; ...`) or one inside a pipeline, bash stays where it was, so a later cd's folder
      // could be judged from the wrong place.
      if (k !== 0 || (seg.next !== null && seg.next !== '&&')) return why('`cd` comes first, followed only by && or nothing');
      // Canonical, as the designer's script check is: the project directory and the hook's cwd
      // can name one folder differently (an 8.3 name, a symlink such as macOS's /var).
      // bash reads a leading - as an option: `cd -` goes to $OLDPWD, a bare `cd -P` to $HOME.
      if (words.length !== 2 || words[1].startsWith('-') || repoRelative(root, words[1], fromShell(cwd)) === null) return why('`cd` takes one folder inside the project');
      continue;
    }
    // Bare names only: ./evil/git is whatever program sits there, not git.
    if (head === 'git' || head === 'gh' || READERS.has(head)) continue;
    const refused = head === 'pnpm' ? pnpmRefusal(words) : head;
    if (refused) return why(`\`${refused}\` is not on the list`);
  }
  return null;
}

module.exports = { workerRefusal, workerFence, stripPwdFix };
