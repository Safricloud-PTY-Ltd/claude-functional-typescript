// Tests for verify-install.mjs: that it never writes in the project it checks, and that its live
// guard probe catches a guard that allows everything and one that refuses everything. Installs
// with the real bin/cli.mjs into temp directories. Run from a shell whose `bash` is the one the
// hooks use (Git Bash on Windows):
//   node --test .github/scripts/verify-install.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = join(ROOT, '.github', 'scripts', 'verify-install.mjs');

// A project the CLI installed into, removed after the test.
const install = (t) => {
  const target = mkdtempSync(join(tmpdir(), 'verify-install-test-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'cli.mjs'), target], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return target;
};

const verify = (target) =>
  spawnSync(process.execPath, [SCRIPT, target], { cwd: ROOT, encoding: 'utf8' });

test('a failing verification leaves the project it checks untouched', (t) => {
  const target = install(t);
  const contract = join(target, 'packages', 'app', 'src', 'orders', 'lineTotal.ts');
  const lock = join(target, '.claude', 'locks', 'held-by-someone');
  mkdirSync(join(contract, '..'), { recursive: true });
  mkdirSync(join(lock, '..'), { recursive: true });
  writeFileSync(contract, 'export const sentinel = 1;\n');
  writeFileSync(lock, 'sentinel lock\n');
  const r = verify(target);
  assert.equal(r.status, 1, 'the lock is not payload, so verification must fail');
  assert.match(r.stderr, /\.claude\/locks\/held-by-someone/);
  assert.equal(readFileSync(contract, 'utf8'), 'export const sentinel = 1;\n');
  assert.equal(readFileSync(lock, 'utf8'), 'sentinel lock\n');
  assert.equal(existsSync(join(contract, '..', 'lineTotal.test.ts')), false);
});

test('a guard that allows everything is caught by the deny case', (t) => {
  const target = install(t);
  writeFileSync(
    join(target, '.claude', 'hooks', 'guard-writes.sh'),
    '#!/usr/bin/env bash\nexit 0\n',
  );
  const r = verify(target);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /a test-writer writing README\.md exited 0, want 2/);
});

test('a guard that refuses everything is caught by the allow case', (t) => {
  const target = install(t);
  writeFileSync(
    join(target, '.claude', 'hooks', 'guard-writes.sh'),
    '#!/usr/bin/env bash\nexit 2\n',
  );
  const r = verify(target);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /a test-writer writing a test beside its contract exited 2, want 0/);
});

test('a target with no .claude/ is reported as nothing installed', (t) => {
  const target = mkdtempSync(join(tmpdir(), 'verify-install-empty-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const r = verify(target);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nothing was installed/);
});
