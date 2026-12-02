// Tests for gh-policy.cjs's command tree: that its read paths are real paths in it, and that
// every path in it is one gh 2.89.0 has. The behaviour of the rules is tested through the hook,
// in git-policy.test.cjs.
//   node --test .claude/hooks/gh-policy.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { commandPath, TREE, READS, WEB } = require('./gh-policy.cjs');

// Every canonical path the tree names: its groups and their subcommands, aliases dropped.
const PATHS = Object.entries(TREE).flatMap(([key, children]) => {
  const group = key.split('|')[0];
  return [group, ...children.split(' ').filter(Boolean).map((c) => `${group} ${c.split('|')[0]}`)];
});

test('every read is a path in the tree, reached by its own words', () => {
  for (const read of READS) {
    assert.ok(PATHS.includes(read), read);
    assert.deepEqual(commandPath(read.split(' ')), read.split(' '), read);
  }
});

test('aliases resolve to their command, and words that are not gh commands stop the path', () => {
  assert.deepEqual(commandPath(['cs', 'ls', '-L', '5']), ['codespace', 'list']);
  assert.deepEqual(commandPath(['ext', 'ls']), ['extension', 'list']);
  assert.deepEqual(commandPath(['repo', 'autolink', 'new']), ['repo', 'autolink', 'create']);
  assert.deepEqual(commandPath(['issue', 'mine']), ['issue']);
  assert.deepEqual(commandPath(['pr', '-R', 'o/r', 'view']), ['pr']);
  assert.deepEqual(commandPath(['extension', 'exec', 'x']), ['extension']);
  assert.deepEqual(commandPath(['ls']), []);
});

// The table was taken from gh 2.89.0. On that version, every path in it must be one gh lists in
// `gh help reference`; on any other the check is skipped, since a newer gh may move commands
// (one it adds is refused until the table names it, which fails closed).
const version = spawnSync('gh', ['--version'], { encoding: 'utf8' });
const is289 = version.status === 0 && /^gh version 2\.89\.0 /.test(version.stdout);
test('every path in the tree is one gh 2.89.0 has', { skip: !is289 && `gh is ${version.status === 0 ? version.stdout.split('\n')[0] : 'not installed'}, not 2.89.0` }, () => {
  const reference = spawnSync('gh', ['help', 'reference'], { encoding: 'utf8' });
  assert.equal(reference.status, 0, reference.stderr);
  const listed = new Set(reference.stdout.split('\n')
    .filter((l) => /^#+ gh /.test(l))
    .map((l) => l.replace(/^#+ gh /, '').replace(/ [<[{-].*$/, '').trim()));
  const missing = PATHS.filter((p) => !listed.has(p));
  assert.deepEqual(missing, [], `paths gh 2.89.0 doesn't list: ${missing.join(', ')}`);
});

test('the reads said to open a browser with -w are exactly those whose help lists -w, --web', { skip: !is289 && 'gh is not 2.89.0' }, () => {
  for (const read of READS) {
    const help = spawnSync('gh', ['help', ...read.split(' ')], { encoding: 'utf8' });
    assert.equal(WEB.has(read), /-w, --web\b/.test(help.stdout + help.stderr), read);
  }
  for (const read of WEB) assert.ok(READS.has(read), `${read} is in WEB but not a read`);
});
