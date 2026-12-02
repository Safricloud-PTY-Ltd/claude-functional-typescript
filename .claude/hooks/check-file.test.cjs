// Tests for check-file.sh: which vitest run an edited file gets. A slow or perf test gets none,
// because the normal run excludes it. Run from a shell whose `bash` is the one the hooks use
// (Git Bash on Windows):
//   node --test .claude/hooks/check-file.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ORDERS = ['packages', 'app', 'src', 'orders'];
const REL = ORDERS.join('/');
// Stubs for node_modules/.bin, which the hook prefers over pnpm exec. A tsgo that fails its
// --version probe sends the hook to tsc without reaching the machine's pnpm; vitest records
// its arguments, one run per line.
const BIN = {
  tsgo: '#!/bin/sh\nexit 1\n',
  tsc: '#!/bin/sh\nexit 0\n',
  eslint: '#!/bin/sh\nexit 0\n',
  vitest: '#!/bin/sh\nprintf \'%s\\n\' "$*" >> vitest-args.log\nexit 0\n',
};

// A fake project: the hook under .claude/hooks, stub tools, and the given files in
// packages/app/src/orders/. Returns a function that runs the hook for one edited file and
// reports its exit status and the vitest runs it made.
function setup(t, files, tools = {}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'check-file-test-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const hooks = path.join(repo, '.claude', 'hooks');
  const bin = path.join(repo, 'node_modules', '.bin');
  [hooks, bin, path.join(repo, ...ORDERS)].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  ['check-file.sh', 'hook-input.cjs'].forEach((f) => fs.copyFileSync(path.join(__dirname, f), path.join(hooks, f)));
  Object.entries({ ...BIN, ...tools }).forEach(([name, body]) => fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 }));
  files.forEach((f) => fs.writeFileSync(path.join(repo, ...ORDERS, f), 'export {};\n'));
  const log = path.join(repo, 'vitest-args.log');
  return (file, agentType = 'architect') => {
    fs.rmSync(log, { force: true });
    // The hook's own input shape: an absolute path in the platform's spelling (backslashes on Windows).
    const r = spawnSync('bash', [path.join(hooks, 'check-file.sh')], {
      input: JSON.stringify({ agent_id: 'a-1', agent_type: agentType, tool_input: { file_path: path.join(repo, ...ORDERS, file) } }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo },
      encoding: 'utf8',
    });
    const runs = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    const tscLog = path.join(repo, 'tsc-args.log');
    const tscArgs = fs.existsSync(tscLog) ? fs.readFileSync(tscLog, 'utf8').trim().split('\n') : [];
    return { status: r.status, stderr: r.stderr, runs, tscArgs };
  };
}

const FILES = ['probe.ts', 'probe.test.ts', 'probe.slow.test.ts', 'probe.perf.test.ts', 'View.slow.test.tsx', 'View.perf.test.tsx'];

test('an edited normal test is run by file', (t) => {
  const edit = setup(t, FILES);
  const r = edit('probe.test.ts');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.runs, [`run ${REL}/probe.test.ts`]);
});

test('an edited slow or perf test gets no vitest run', (t) => {
  const edit = setup(t, FILES);
  for (const file of ['probe.slow.test.ts', 'probe.perf.test.ts', 'View.slow.test.tsx', 'View.perf.test.tsx']) {
    const r = edit(file);
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
    assert.deepEqual(r.runs, [], file);
  }
});

// #26: what a sub-agent sees of a failed typecheck. tsc's non-pretty output, with a reason on an
// indented continuation line, a file whose name extends the edited one's, and an error that
// names no file.
const TSC_OUTPUT = [
  `${REL}/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.`,
  `${REL}/a.tsx(1,1): error TS1005: ';' expected.`,
  `${REL}/a.ts(9,1): error TS2741: Property 'x' is missing in type '{}' but required in type 'T'.`,
  `  ${REL}/types.ts(4,3): 'x' is declared here.`,
  `${REL}/b.ts(2,2): error TS2304: Cannot find name 'q'.`,
  '  b.ts continues here.',
  `${REL}/a.ts:12:5 - error TS2554: Expected 1 arguments, but got 0.`,
  "error TS5083: Cannot read file 'tsconfig.base.json'.",
];
const TSC = `#!/bin/sh\nprintf '%s\\n' "$*" >> tsc-args.log\ncat <<'EOF'\n${TSC_OUTPUT.join('\n')}\nEOF\nexit 1\n`;

test('a sub-agent sees its own file\'s diagnostics whole, a.tsx\'s not at all, and errors that name no file', (t) => {
  const edit = setup(t, ['a.ts', 'a.tsx', 'b.ts'], { tsc: TSC });
  const r = edit('a.ts', 'implementor');
  assert.equal(r.status, 2, r.stderr);
  const shown = r.stderr.split('\n').filter((l) => l && !l.startsWith('=='));
  assert.deepEqual(shown, [TSC_OUTPUT[0], TSC_OUTPUT[2], TSC_OUTPUT[3], TSC_OUTPUT[6], TSC_OUTPUT[7]]);
});

test('the typecheck runs with --pretty false, so its output has the same shape with or without a terminal', (t) => {
  const edit = setup(t, ['a.ts'], { tsc: TSC });
  assert.deepEqual(edit('a.ts', 'implementor').tscArgs, ['--noEmit --pretty false']);
});

test('an edited barrel or types.ts runs no tests, index.tsx included', (t) => {
  const edit = setup(t, ['index.ts', 'index.test.ts', 'index.tsx', 'index.test.tsx', 'types.ts', 'types.test.ts']);
  for (const file of ['index.ts', 'index.tsx', 'types.ts']) {
    const r = edit(file, 'architect');
    assert.equal(r.status, 0, `${file}: ${r.stderr}`);
    assert.deepEqual(r.runs, [], file);
  }
});

test('an edited contract runs its normal test, never its slow or perf sibling', (t) => {
  const edit = setup(t, FILES);
  const r = edit('probe.ts', 'implementor');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.runs, [`run ${REL}/probe.test.ts`]);
});
