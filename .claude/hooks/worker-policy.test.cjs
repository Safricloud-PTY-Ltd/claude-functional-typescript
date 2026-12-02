// Tests for worker-policy.cjs, through the hook: what a test-writer's or implementor's Bash may
// run. Every allowed case is a command shape the agent files or brief templates name; the
// refused ones are shell writes and the flags that write files or run programs.
//   node --test .claude/hooks/worker-policy.test.cjs
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const support = require('./test-support.cjs');

const ROOT = support.makeProject(test.after, { prefix: 'worker-policy-test-' });
fs.mkdirSync(path.join(ROOT, 'packages', 'app', 'src'), { recursive: true });

// The hook's input for `who` running `command` through `tool`, as the harness sends it.
const ask = (who, command, tool = 'Bash') => support.ask(ROOT, who, command, { tool });
const F = 'packages/app/src/orders/core/pricing/lineTotal';

test('the validation and reads the agent files and briefs name are allowed', () => {
  for (const command of [
    `pnpm exec vitest run ${F}.test.ts`,
    `pnpm exec vitest related --run ${F}.ts; pnpm exec eslint ${F}.ts`,
    `pnpm exec vitest run --mode slow ${F}.slow.test.ts`,
    `pnpm exec vitest run --mode=perf ${F}.perf.test.ts`,
    `pnpm exec vitest run ${F}.test.ts -t 'returns InvalidDiscount when discount is above 1' --reporter verbose`,
    `pnpm exec vitest run ${F}.test.ts --passWithNoTests --silent --no-color`,
    'pnpm exec vitest list packages/app',
    'pnpm exec tsgo --noEmit | grep -F packages/app/src/orders/',
    'pnpm exec tsc --noEmit --pretty false 2>&1 | head -50',
    'pnpm exec tsc -p tsconfig.json --noEmit --listFilesOnly',
    'pnpm exec tsgo --version',
    'pnpm exec eslint --max-warnings 0 packages/app/src/orders',
    `pnpm exec eslint --max-warnings 0 -- ${F}.ts`,
    'pnpm exec eslint -f json packages/app/src/orders',
    'pnpm exec prettier --check packages/app/src/orders',
    'pnpm exec prettier -l -u packages/app/src/orders',
    `git status --short -- packages/app && git diff -- ${F}.ts`,
    "git grep -n '@stub' -- packages/app/src/orders",
    'gh issue view 3 --json body',
    `cat ${F}.ts | head -20`, 'ls packages/app/src', 'wc -l packages/app/src/x.ts', 'pwd', 'echo done',
    `cd packages/app && pnpm exec vitest run src/x.test.ts`,
    `cd "$(pwd -W)" && pnpm exec vitest run ${F}.test.ts`,
    `cd "$(pwd -W)"; pnpm exec vitest run ${F}.test.ts`,
    `cd "$(pwd -W)" && cd packages/app && pnpm exec vitest run src/x.test.ts`, 'cd .claude',
    `pnpm exec vitest run ${F}.test.ts || true`,
    `pnpm exec vitest run ${F}.test.ts\npnpm exec eslint ${F}.ts`,
  ]) {
    for (const who of ['test-writer', 'implementor']) {
      const r = ask(who, command);
      assert.equal(r.status, 0, `${who}: ${command}: ${r.stderr}`);
    }
  }
});

function refused(command, pattern) {
  for (const who of ['test-writer', 'implementor']) {
    const r = ask(who, command);
    assert.equal(r.status, 2, `${who}: ${JSON.stringify(command)} was allowed`);
    assert.match(r.stderr, pattern, `${who}: ${command}: ${r.stderr}`);
  }
}

test('shell writes are refused: no redirection, chaining into an unlisted command, or subshell', () => {
  for (const command of [`echo x > ${F}.ts`, `cat a >> ${F}.ts`, `pnpm exec vitest run x 2>log.txt`,
    `pnpm exec vitest run x &>log.txt`, `pnpm exec vitest run x >&2out.txt`, `pnpm exec vitest run x >&-x`]) {
    refused(command, /redirection to a file/);
  }
  for (const command of [`sed -i s/a/b/ ${F}.ts`, `tee ${F}.ts`, 'node -e "require(1)"', "bash -c 'ls'", 'rg --pre cat x',
    'pnpm test', 'pnpm install', 'pnpm exec node x.js', 'npx vitest run x', `pnpm exec vitest run x && sed -i s/a/b/ ${F}.ts`,
    'cp a b', 'rm -rf packages', 'touch x.ts']) {
    refused(command, /is not on the list/);
  }
  refused('pnpm exec vitest run x &', /`&`/);
  refused('(pnpm exec vitest run x)', /`\(`/);
  refused('FOO=1 pnpm exec vitest run x', /environment variable/);
  refused('pnpm exec vitest run "$(cat x)"', /command substitution/);
  refused('pnpm exec vitest run *.test.ts', /expand/);
  refused('pnpm exec vitest run $FILE', /expand/);
  refused('pnpm exec vitest run x\rrm y', /control character/);
  refused('cd .. && ls', /inside the project/);
  refused('cd /tmp && ls', /inside the project/);
  // bash reads these as options: cd - goes to $OLDPWD, a bare cd -P or cd -L to $HOME.
  for (const command of ['cd - && ls', 'cd -P && ls', 'cd -L && ls', 'cd -P .claude && ls', 'cd -- .. && ls']) refused(command, /inside the project/);
  // After a cd that fails, or one in a pipeline, bash stays put: cd comes first, then && only.
  for (const command of ['cd .claude || ls', 'cd .claude; ls', 'cd .claude | ls', 'cd nowhere || cd ..', 'cd .claude && cd ..',
    'ls && cd .claude', 'pnpm exec vitest run x && cd .claude && ls', 'cd .claude\nls']) {
    refused(command, /`cd` comes first/);
  }
  refused('cd "$(pwd -W)" && sed -i s/a/b/ x.ts', /is not on the list/);
});

test('vitest: run, related or list, and only flags that write nothing and run nothing else', () => {
  for (const command of ['pnpm exec vitest', 'pnpm exec vitest x.test.ts', 'pnpm exec vitest --silent init', 'pnpm exec vitest init',
    'pnpm exec vitest bench', 'pnpm exec vitest run -u', 'pnpm exec vitest run -ut name', 'pnpm exec vitest run --update',
    'pnpm exec vitest run --output-file=x --reporter=json', 'pnpm exec vitest run --outputFile x', 'pnpm exec vitest run --reporter=blob',
    'pnpm exec vitest run --reporter html', 'pnpm exec vitest list --json=x', 'pnpm exec vitest run --coverage',
    'pnpm exec vitest run --typecheck.checker ./x', 'pnpm exec vitest run --ui', 'pnpm exec vitest run --api', 'pnpm exec vitest run --clearCache',
    'pnpm exec vitest run --mode full', 'pnpm exec vitest run --config evil.config.ts', 'pnpm exec vitest run --fsModuleCachePath x']) {
    refused(command, /is not on the list/);
  }
});

test('tsc and tsgo: --noEmit, compared case-insensitively, and no response file', () => {
  for (const command of ['pnpm exec tsc', 'pnpm exec tsgo', 'pnpm exec tsc --noEmit false', 'pnpm exec tsc --noEmit true',
    'pnpm exec tsc --noEmit --INCREMENTAL', 'pnpm exec tsc --noEmit -i', 'pnpm exec tsc --noEmit --OutDir zz',
    'pnpm exec tsc --noEmit --TSBUILDINFOFILE x', 'pnpm exec tsc --noEmit --generatetrace d', 'pnpm exec tsc --noEmit @x.test.ts',
    'pnpm exec tsc --noEmit --generateCpuProfile p', 'pnpm exec tsgo --noEmit --pprofDir d', 'pnpm exec tsc --noEmit -p evil.json',
    'pnpm exec tsc --init', 'pnpm exec tsc -b', 'pnpm exec tsc --noEmit x.ts']) {
    refused(command, /is not on the list/);
  }
});

test('eslint and prettier: no fixing, writing, caching or servers', () => {
  for (const command of ['pnpm exec eslint --fix x.ts', 'pnpm exec eslint --fix-dry-run x.ts', 'pnpm exec eslint -o out x.ts',
    'pnpm exec eslint --output-file out x.ts', 'pnpm exec eslint --cache --cache-location x.ts a.ts', 'pnpm exec eslint --suppress-all x.ts',
    'pnpm exec eslint --inspect-config', 'pnpm exec eslint --mcp', 'pnpm exec eslint -f html x.ts', 'pnpm exec eslint --max-warnings x a.ts',
    'pnpm exec prettier --write x.ts', 'pnpm exec prettier -w x.ts', 'pnpm exec prettier -cw x.ts', 'pnpm exec prettier --cache x.ts',
    'pnpm exec prettier --plugin ./x.cjs x.ts']) {
    refused(command, /is not on the list/);
  }
});

// The project directory and the hook's cwd can spell one folder differently: an 8.3 name
// (C:\Users\SOMEON~1) against the long one, or a symlink (macOS's /var against /private/var).
test('cd is judged on the canonical path: every spelling of the project names the same folders', (t) => {
  const spellings = [ROOT, fs.realpathSync.native(ROOT)];
  const link = path.join(os.tmpdir(), `worker-policy-link-${process.pid}-${Date.now()}`);
  try {
    fs.symlinkSync(spellings[1], link, process.platform === 'win32' ? 'junction' : 'dir');
    // The link alone, never through it: a junction is removed with rmdir, a symlink with unlink.
    t.after(() => { try { fs.unlinkSync(link); } catch { fs.rmdirSync(link); } });
    spellings.push(link);
  } catch {
    // No symlink here; the other spellings still run.
  }
  if (new Set(spellings).size < 2) {
    t.skip('this project has one spelling here, so there is nothing to compare');
    return;
  }
  for (const root of spellings) {
    for (const cwd of spellings) {
      const inside = support.ask(root, 'implementor', 'cd .claude && ls', { cwd });
      assert.equal(inside.status, 0, `project ${root}, cwd ${cwd}: ${inside.stderr}`);
      const outside = support.ask(root, 'implementor', 'cd .. && ls', { cwd });
      assert.equal(outside.status, 2, `project ${root}, cwd ${cwd}: cd .. was allowed`);
    }
  }
});

test('the fence is the test-writer\'s and implementor\'s alone', () => {
  for (const who of ['architect', 'Explore']) {
    const r = ask(who, 'sed -n 1p x.ts && ls > list.txt');
    assert.equal(r.status, 0, `${who}: ${r.stderr}`);
  }
});

test('their Monitor is refused outright, and their PowerShell', () => {
  for (const who of ['test-writer', 'implementor']) {
    assert.match(ask(who, `pnpm exec vitest run ${F}.test.ts`, 'Monitor').stderr, /Monitor is not the/);
    assert.match(ask(who, 'Get-Date', 'PowerShell').stderr, /PowerShell is the main session's/);
  }
});
